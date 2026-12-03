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
                      light -- [PI ARGS]...  the same, without Light's commands and flags",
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
They are tried in that order, and the first kind that matches any session decides.

Every other argument goes to Pi: `light --continue` starts a session running `pi --continue`.
Pi's commands (install, remove, uninstall, update, list, config, auth, mcp) and its
non-interactive modes (-p, --mode json|rpc, --export, --list-models) run Pi directly,
without a session, as does Pi when stdin or stdout is not a terminal. After `light --`
Light's own commands and flags do not apply. Pi's help: light -- --help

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

/// Where `light`'s arguments go. `terminal` says whether stdin and stdout are both terminals: without
/// them Pi prints instead of opening its TUI, so it runs directly.
pub(super) fn route(args: Vec<OsString>, terminal: bool) -> Result<Route, clap::Error> {
    let first = args.first().and_then(|arg| arg.to_str());
    if first == Some("--") {
        return Ok(pi_route(args[1..].to_vec(), terminal));
    }
    if first.is_some_and(|arg| VERBS.contains(&arg)) {
        return Cli::try_parse_from(
            [OsStr::new("light")]
                .into_iter()
                .chain(args.iter().map(OsString::as_os_str)),
        )
        .map(|cli| Route::Verb(cli.verb));
    }
    let flags = PiFlags::of(&args);
    if flags.help {
        return Ok(Route::Help);
    }
    if flags.version {
        return Ok(Route::Version);
    }
    Ok(pi_route(args, terminal))
}

/// Pi's own routing: its commands and anything that does not open its TUI run Pi directly.
fn pi_route(args: Vec<OsString>, terminal: bool) -> Route {
    let command = args
        .first()
        .and_then(|arg| arg.to_str())
        .is_some_and(|arg| PI_COMMANDS.contains(&arg));
    let flags = PiFlags::of(&args);
    if command || !terminal || flags.direct || flags.help || flags.version {
        Route::Pi(args)
    } else {
        Route::New(args)
    }
}

/// The flags that decide a route, read the way Pi 1.7.0's `parseArgs` (dist/cli/args.js) reads them, so
/// another flag's value never counts.
#[derive(Default)]
struct PiFlags {
    help: bool,
    version: bool,
    /// Print, JSON, RPC, export or model-list mode.
    direct: bool,
}

/// Pi flags that take the next argument whatever it is.
const VALUE_FLAGS: [&str; 22] = [
    "--provider",
    "--model",
    "--api-key",
    "--system-prompt",
    "--append-system-prompt",
    "--name",
    "-n",
    "--session",
    "--session-id",
    "--fork",
    "--session-dir",
    "--models",
    "--tools",
    "-t",
    "--exclude-tools",
    "-xt",
    "--thinking",
    "--extension",
    "-e",
    "--skill",
    "--prompt-template",
    "--theme",
];

impl PiFlags {
    fn of(args: &[OsString]) -> Self {
        let mut flags = Self::default();
        let mut args = args.iter().map(|arg| arg.to_str().unwrap_or("")).peekable();
        // Pi takes these values only when they look like one.
        let plain = |next: &&str| !next.starts_with('-') && !next.starts_with('@');
        let unflagged = |next: &&str| !next.starts_with('-');
        while let Some(arg) = args.next() {
            match arg {
                // Everything after Pi's own `--` is a message.
                "--" => break,
                "-h" | "--help" => flags.help = true,
                "-v" | "--version" => flags.version = true,
                "-p" | "--print" => {
                    flags.direct = true;
                    args.next_if(|next| !next.starts_with('@') && (!next.starts_with('-') || next.starts_with("---")));
                }
                "--list-models" => {
                    flags.direct = true;
                    args.next_if(plain);
                }
                "--export" => flags.direct |= args.next().is_some(),
                "--mode" => {
                    let mode = args.next_if(unflagged);
                    flags.direct |= matches!(mode, Some("json" | "rpc"));
                }
                "--use-theme" | "--tui-mode" => {
                    args.next_if(unflagged);
                }
                _ if VALUE_FLAGS.contains(&arg) => {
                    args.next();
                }
                // Pi gives an unknown long flag (an extension's) the next plain argument.
                _ if arg.starts_with("--") && !arg.contains('=') => {
                    args.next_if(plain);
                }
                _ => {}
            }
        }
        flags
    }
}

pub(super) fn help() -> String {
    Cli::command().render_help().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route_of(args: &[&str]) -> Route {
        route(os(args), true).unwrap()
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
            // Pi reads these as a message or an unknown flag, not as print or export.
            &["--mode=json"],
            &["--export=a.jsonl"],
            // Another flag's value.
            &["-n", "-h"],
            &["--model", "-p"],
            &["--system-prompt", "-v"],
            &["--some-extension-flag", "--print-me"],
        ] {
            assert_eq!(route_of(args), Route::New(os(args)), "{args:?}");
        }
    }

    #[test]
    fn after_a_separator_pi_decides() {
        assert_eq!(route_of(&["--", "attach"]), Route::New(os(&["attach"])));
        assert_eq!(route_of(&["--", "--help"]), Route::Pi(os(&["--help"])));
        assert_eq!(route_of(&["--", "-v"]), Route::Pi(os(&["-v"])));
        assert_eq!(route_of(&["--", "list"]), Route::Pi(os(&["list"])));
        assert_eq!(route_of(&["--", "-p", "hi"]), Route::Pi(os(&["-p", "hi"])));
    }

    #[test]
    fn without_a_terminal_pi_prints_so_it_runs_directly() {
        for args in [&[][..], &["--continue"], &["--", "attach"]] {
            let expected = if args.first() == Some(&"--") { &args[1..] } else { args };
            assert_eq!(route(os(args), false).unwrap(), Route::Pi(os(expected)), "{args:?}");
        }
        assert_eq!(
            route(os(&["ls"]), false).unwrap(),
            Route::Verb(Verb::Ls { json: false })
        );
    }

    #[test]
    fn pi_commands_and_non_interactive_modes_run_pi_directly() {
        for args in [
            &["list"][..],
            &["install", "npm:x"],
            &["mcp"],
            &["-p", "hi"],
            &["--print", "hi"],
            &["--mode", "json", "hi"],
            &["--mode", "rpc"],
            &["--export", "a.jsonl"],
            &["--list-models", "son"],
            &["-c", "-p", "hi"],
            &["--some-extension-flag", "-p"],
        ] {
            assert_eq!(route_of(args), Route::Pi(os(args)), "{args:?}");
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
            assert!(route(os(args), true).is_err(), "{args:?}");
        }
    }
}
