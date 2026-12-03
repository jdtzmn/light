//! Splits `light`'s arguments between Light's own verbs, a new session, and Pi run directly.

use clap::{CommandFactory, Parser, Subcommand};
use std::ffi::{OsStr, OsString};

/// Light's verbs; any other first argument belongs to Pi.
const VERBS: [&str; 7] = ["attach", "ls", "kill", "detach", "nap", "wake", "status"];
/// Pi's own subcommands, which never start an interactive session.
const PI_COMMANDS: [&str; 8] = [
    "install",
    "remove",
    "uninstall",
    "update",
    "list",
    "config",
    "auth",
    "mcp",
];

#[derive(Parser)]
#[command(
    name = "light",
    disable_version_flag = true,
    disable_help_subcommand = true,
    override_usage = "light [PI ARGS]...     start a Pi session and attach to it\n       \
                      light <COMMAND>        manage sessions\n       \
                      light -- [PI ARGS]...  run Pi directly",
    after_help = AFTER_HELP
)]
struct Cli {
    #[command(subcommand)]
    verb: Verb,
    /// Print Light's version and the Pi version it hosts
    #[arg(short = 'v', long)]
    version: bool,
}

const AFTER_HELP: &str = "\
SESSION is a session number, a Pi session name (-n), a folder name or an ID prefix.
A number wins over a name or folder that looks like one.

Every other argument goes to Pi: `light --continue` starts a session running `pi --continue`.
Pi's commands (install, remove, uninstall, update, list, config, auth, mcp) and its
non-interactive modes (-p, --mode json|rpc, --export, --list-models) run Pi directly,
without a session, as does anything after `light --`. Pi's help: light -- --help

While attached, press Ctrl-\\ then d to detach (Ctrl-\\ twice sends one Ctrl-\\).";

#[derive(Debug, PartialEq, Subcommand)]
pub(super) enum Verb {
    /// Attach to a session, waking it if napped; pick one when SESSION is left out
    Attach { session: Option<String> },
    /// List sessions
    Ls {
        /// Print the broker's JSON instead of a table
        #[arg(long)]
        json: bool,
    },
    /// Quit a session (forced after 5 s)
    Kill { session: String },
    /// Detach whichever client is attached to a session
    Detach { session: String },
    /// Drop a session's renderer; the agent keeps running
    Nap { session: String },
    /// Rebuild a napped session's renderer
    Wake { session: String },
    /// Print one session's status as JSON
    Status { session: String },
}

#[derive(Debug, PartialEq)]
pub(super) enum Route {
    Help,
    Version,
    /// Run Pi directly with these arguments, without the broker.
    Pi(Vec<OsString>),
    /// Start a session running Pi with these arguments.
    New(Vec<OsString>),
    Verb(Verb),
}

pub(super) fn route(args: Vec<OsString>) -> Result<Route, clap::Error> {
    let first = args.first().and_then(|arg| arg.to_str());
    if first == Some("--") {
        return Ok(Route::Pi(args[1..].to_vec()));
    }
    if first.is_some_and(|arg| VERBS.contains(&arg)) {
        return Cli::try_parse_from(
            [OsStr::new("light")]
                .into_iter()
                .chain(args.iter().map(OsString::as_os_str)),
        )
        .map(|cli| Route::Verb(cli.verb));
    }
    if first.is_some_and(|arg| PI_COMMANDS.contains(&arg)) {
        return Ok(Route::Pi(args));
    }
    // Pi takes no `--` of its own, so the flags that decide the route all come before one.
    let flags: Vec<&str> = args
        .iter()
        .map(|arg| arg.to_str().unwrap_or(""))
        .take_while(|&arg| arg != "--")
        .collect();
    if flags.iter().any(|&arg| arg == "-h" || arg == "--help") {
        return Ok(Route::Help);
    }
    if flags.iter().any(|&arg| arg == "-v" || arg == "--version") {
        return Ok(Route::Version);
    }
    let direct = flags.iter().enumerate().any(|(index, &arg)| {
        matches!(
            arg,
            "-p" | "--print" | "--export" | "--list-models" | "--mode=json" | "--mode=rpc"
        ) || arg.starts_with("--export=")
            || (arg == "--mode" && matches!(flags.get(index + 1), Some(&("json" | "rpc"))))
    });
    Ok(if direct { Route::Pi(args) } else { Route::New(args) })
}

pub(super) fn help() -> String {
    Cli::command().render_help().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route_of(args: &[&str]) -> Route {
        route(args.iter().map(OsString::from).collect()).unwrap()
    }

    fn os(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    #[test]
    fn pi_arguments_start_a_session_without_a_separator() {
        assert_eq!(route_of(&[]), Route::New(vec![]));
        for args in [
            &["--continue"][..],
            &["-n", "fixer", "fix the build"],
            &["--model", "x", "--", "-p"],
            &["--mode", "text"],
            &["new"],
        ] {
            assert_eq!(route_of(args), Route::New(os(args)), "{args:?}");
        }
    }

    #[test]
    fn pi_commands_and_non_interactive_modes_run_pi_directly() {
        for args in [
            &["--", "attach"][..],
            &["--", "--help"],
            &["list"],
            &["install", "npm:x"],
            &["mcp"],
            &["-p", "hi"],
            &["--print", "hi"],
            &["--mode", "json", "hi"],
            &["--mode=rpc"],
            &["--export", "a.jsonl"],
            &["--list-models", "son"],
            &["-c", "-p", "hi"],
        ] {
            let expected = if args[0] == "--" { &args[1..] } else { args };
            assert_eq!(route_of(args), Route::Pi(os(expected)), "{args:?}");
        }
    }

    #[test]
    fn help_and_version_are_lights_own() {
        assert_eq!(route_of(&["--help"]), Route::Help);
        assert_eq!(route_of(&["-c", "-h"]), Route::Help);
        assert_eq!(route_of(&["--version"]), Route::Version);
        assert_eq!(route_of(&["-v"]), Route::Version);
        let help = help();
        for text in [
            "attach",
            "ls",
            "kill",
            "detach",
            "nap",
            "wake",
            "status",
            "Ctrl-\\ then d",
            "light -- --help",
        ] {
            assert!(help.contains(text), "help lacks {text:?}:\n{help}");
        }
    }

    #[test]
    fn reserved_verbs_parse_their_arguments() {
        assert_eq!(route_of(&["attach"]), Route::Verb(Verb::Attach { session: None }));
        assert_eq!(
            route_of(&["attach", "2"]),
            Route::Verb(Verb::Attach {
                session: Some("2".into())
            })
        );
        assert_eq!(route_of(&["ls"]), Route::Verb(Verb::Ls { json: false }));
        assert_eq!(route_of(&["ls", "--json"]), Route::Verb(Verb::Ls { json: true }));
        assert_eq!(
            route_of(&["kill", "fixer"]),
            Route::Verb(Verb::Kill {
                session: "fixer".into()
            })
        );
        for args in [
            &["kill"][..],
            &["ls", "extra"],
            &["attach", "1", "2"],
            &["nap", "--bogus", "1"],
        ] {
            assert!(route(os(args)).is_err(), "{args:?}");
        }
    }
}
