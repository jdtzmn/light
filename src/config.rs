//! Light's settings files: a user file and a project file, under the environment.
//!
//! Per key, an environment variable wins over the project file, which wins over the user file. `light`
//! reads and checks the files, so mistakes show on its terminal; `lightd` stays environment-only, and
//! `light` hands it the daemon-wide values when it starts one.
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::{env, fs, io};

const MODELS: [&str; 3] = ["dedicated", "worker", "shared"];

/// The host model when neither a config file nor LIGHT_HOST_MODEL names one.
pub const DEFAULT_MODEL: &str = "shared";

/// Sessions per shard when nothing sets it: a worker carries its own isolate (tens of MB); a shared-isolate
/// session costs far less, but a stall on a shard's one thread freezes all of its sessions, so the cap
/// bounds the blast radius.
pub fn default_sessions_per_host(model: &str) -> usize {
    if model == "shared" { 10 } else { 5 }
}

/// How long a session may go without output or input before it naps, when nothing sets it.
pub const NAP_AFTER_IDLE_MS: u64 = 60 * 1_000;

/// A flag as an environment variable spells it.
pub fn parse_flag(text: &str) -> Option<bool> {
    match text {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Model,
    Count,
    Flag,
}

struct Setting {
    section: &'static str,
    key: &'static str,
    /// The variable that overrides it, which `lightd` or a host reads.
    var: &'static str,
    kind: Kind,
    /// Applies to the one `lightd` every project shares, so only the user file and the environment set it.
    daemon: bool,
}

const SETTINGS: &[Setting] = &[
    Setting {
        section: "host",
        key: "model",
        var: "LIGHT_HOST_MODEL",
        kind: Kind::Model,
        daemon: true,
    },
    Setting {
        section: "host",
        key: "sessionsPerShard",
        var: "LIGHT_SESSIONS_PER_HOST",
        kind: Kind::Count,
        daemon: true,
    },
    Setting {
        section: "host",
        key: "workerHeapMb",
        var: "LIGHT_WORKER_HEAP_MB",
        kind: Kind::Count,
        daemon: true,
    },
    Setting {
        section: "nap",
        key: "enabled",
        var: "LIGHT_NAP_ENABLED",
        kind: Kind::Flag,
        daemon: true,
    },
    Setting {
        section: "nap",
        key: "afterIdleMs",
        var: "LIGHT_NAP_IDLE_MS",
        kind: Kind::Count,
        daemon: true,
    },
    Setting {
        section: "hibernate",
        key: "enabled",
        var: "LIGHT_HIBERNATE_ENABLED",
        kind: Kind::Flag,
        daemon: true,
    },
];

/// When lightd naps a session: the resolved `nap.*` settings.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct NapSettings {
    pub enabled: bool,
    pub after_idle_ms: u64,
}

/// What lightd and its hosts are started with: the resolved `host.*`, `nap.*` and `hibernate.*` settings.
#[derive(Debug, PartialEq)]
pub struct DaemonSettings {
    pub model: String,
    pub sessions_per_host: u64,
    /// None leaves the host's own default.
    pub worker_heap_mb: Option<u64>,
    pub nap: NapSettings,
    /// Whether lightd hibernates sessions idle for hours (`hibernate.enabled`).
    pub hibernate: bool,
}

#[derive(Debug, Default)]
pub struct Config {
    /// Values from the files, by variable name, as the variable would hold them.
    vars: BTreeMap<&'static str, String>,
    /// Ignored keys and the like: the settings still apply, but the user should hear of them.
    pub warnings: Vec<String>,
}

impl Config {
    /// The user file and the project file in `cwd`.
    pub fn load(cwd: &Path) -> io::Result<Self> {
        Self::read(user_path().as_deref(), &cwd.join(".light/config.json"))
    }

    fn read(user: Option<&Path>, project: &Path) -> io::Result<Self> {
        let mut config = Self::default();
        if let Some(user) = user {
            config.merge(user, false)?;
        }
        config.merge(project, true)?;
        Ok(config)
    }

    /// The setting `var` names: the environment, else the files. `None` leaves its default.
    pub fn get(&self, var: &str) -> Option<String> {
        env::var(var).ok().or_else(|| self.vars.get(var).cloned())
    }

    /// What a `lightd` started now needs besides the environment it inherits.
    pub fn daemon_vars(&self) -> impl Iterator<Item = (&'static str, &str)> {
        self.vars
            .iter()
            .filter(|(var, _)| env::var_os(var).is_none())
            .map(|(var, value)| (*var, value.as_str()))
    }

    /// The daemon-wide settings a `lightd` started now would run with, as `light reload` sends them. An
    /// environment variable's mistake is an error here as in the files, since lightd would refuse it too.
    pub fn daemon(&self) -> io::Result<DaemonSettings> {
        let invalid = |setting: &Setting| {
            let kind = setting.kind;
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{} must be {}", setting.var, kind.expected()),
            )
        };
        let value = |section: &str, key: &str| {
            let setting = SETTINGS
                .iter()
                .find(|setting| setting.section == section && setting.key == key)
                .unwrap();
            self.get(setting.var).map(|text| (setting, text))
        };
        let model = match value("host", "model") {
            Some((setting, text)) => MODELS
                .contains(&text.as_str())
                .then_some(text)
                .ok_or_else(|| invalid(setting))?,
            None => DEFAULT_MODEL.into(),
        };
        let count = |section: &str, key: &str| {
            value(section, key)
                .map(|(setting, text)| {
                    text.parse::<u64>()
                        .ok()
                        .filter(|&count| count > 0)
                        .ok_or_else(|| invalid(setting))
                })
                .transpose()
        };
        let flag = |section: &str, key: &str| {
            value(section, key)
                .map(|(setting, text)| parse_flag(&text).ok_or_else(|| invalid(setting)))
                .transpose()
        };
        let enabled = flag("nap", "enabled")?;
        Ok(DaemonSettings {
            sessions_per_host: count("host", "sessionsPerShard")?.unwrap_or(default_sessions_per_host(&model) as u64),
            worker_heap_mb: count("host", "workerHeapMb")?,
            nap: NapSettings {
                enabled: enabled.unwrap_or(true),
                after_idle_ms: count("nap", "afterIdleMs")?.unwrap_or(NAP_AFTER_IDLE_MS),
            },
            hibernate: flag("hibernate", "enabled")?.unwrap_or(true),
            model,
        })
    }

    fn merge(&mut self, path: &Path, project: bool) -> io::Result<()> {
        let text = match fs::read_to_string(path) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(failed(path, error)),
        };
        let invalid = |message: String| failed(path, io::Error::new(io::ErrorKind::InvalidData, message));
        let Value::Object(file) = serde_json::from_str(&text).map_err(|error| invalid(error.to_string()))? else {
            return Err(invalid("expected a JSON object".into()));
        };
        let mut sections: Vec<&str> = SETTINGS.iter().map(|setting| setting.section).collect();
        sections.dedup();
        for (section, keys) in &file {
            if !sections.contains(&section.as_str()) {
                self.unknown(path, section, &sections);
                continue;
            }
            let Value::Object(keys) = keys else {
                return Err(invalid(format!("{section} must be an object")));
            };
            for (key, value) in keys {
                let Some(setting) = SETTINGS.iter().find(|s| s.section == section && s.key == key) else {
                    let valid: Vec<String> = SETTINGS
                        .iter()
                        .filter(|s| s.section == section)
                        .map(|s| format!("{section}.{}", s.key))
                        .collect();
                    self.unknown(path, &format!("{section}.{key}"), &valid);
                    continue;
                };
                let value = setting
                    .kind
                    .check(value)
                    .ok_or_else(|| invalid(format!("{section}.{key} must be {}", setting.kind.expected())))?;
                if project && setting.daemon {
                    self.warnings.push(format!(
                        "{}: {section}.{key} is ignored: it applies to the lightd every project shares. Set it in the user config or {}",
                        path.display(),
                        setting.var
                    ));
                } else {
                    self.vars.insert(setting.var, value);
                }
            }
        }
        Ok(())
    }

    fn unknown(&mut self, path: &Path, key: &str, valid: &[impl AsRef<str>]) {
        let valid: Vec<&str> = valid.iter().map(AsRef::as_ref).collect();
        self.warnings.push(format!(
            "{}: unknown key {key} is ignored; valid keys: {}",
            path.display(),
            valid.join(", ")
        ));
    }
}

impl Kind {
    /// The variable's form of `value`, if it is one.
    fn check(self, value: &Value) -> Option<String> {
        match self {
            Kind::Model => value.as_str().filter(|model| MODELS.contains(model)).map(str::to_owned),
            Kind::Count => value.as_u64().filter(|&count| count > 0).map(|count| count.to_string()),
            Kind::Flag => value.as_bool().map(|flag| flag.to_string()),
        }
    }

    fn expected(self) -> &'static str {
        match self {
            Kind::Model => "dedicated, worker or shared",
            Kind::Count => "a positive integer",
            Kind::Flag => "true or false",
        }
    }
}

fn failed(path: &Path, error: io::Error) -> io::Error {
    io::Error::new(error.kind(), format!("{}: {error}", path.display()))
}

/// `$XDG_CONFIG_HOME/light/config.json`, else `~/.config/light/config.json` (also on macOS, as opencode does).
fn user_path() -> Option<PathBuf> {
    let base = match env::var_os("XDG_CONFIG_HOME").map(PathBuf::from) {
        Some(dir) if dir.is_absolute() => dir,
        _ => PathBuf::from(env::var_os("HOME").filter(|home| !home.is_empty())?).join(".config"),
    };
    Some(base.join("light/config.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(user: &str, project: &str) -> io::Result<Config> {
        let dir = std::env::temp_dir().join(format!(
            "light-config-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let (user_file, project_file) = (dir.join("user.json"), dir.join("project.json"));
        fs::write(&user_file, user).unwrap();
        fs::write(&project_file, project).unwrap();
        let config = Config::read(Some(&user_file), &project_file);
        fs::remove_dir_all(&dir).unwrap();
        config
    }

    #[test]
    fn user_file_sets_daemon_wide_values() {
        let config = files(
            r#"{"host":{"model":"shared","sessionsPerShard":7,"workerHeapMb":512}}"#,
            "{}",
        )
        .unwrap();
        assert_eq!(config.vars["LIGHT_HOST_MODEL"], "shared");
        assert_eq!(config.vars["LIGHT_SESSIONS_PER_HOST"], "7");
        assert_eq!(config.vars["LIGHT_WORKER_HEAP_MB"], "512");
        assert!(config.warnings.is_empty());
    }

    #[test]
    fn user_file_sets_the_nap_timings() {
        let config = files(r#"{"nap":{"enabled":false,"afterIdleMs":90000}}"#, "{}").unwrap();
        assert_eq!(config.vars["LIGHT_NAP_ENABLED"], "false");
        assert_eq!(config.vars["LIGHT_NAP_IDLE_MS"], "90000");
        assert!(config.warnings.is_empty());
        assert_eq!(
            config.daemon().unwrap().nap,
            NapSettings {
                enabled: false,
                after_idle_ms: 90_000
            }
        );
    }

    #[test]
    fn user_file_turns_hibernation_off() {
        let config = files(r#"{"hibernate":{"enabled":false}}"#, "{}").unwrap();
        assert_eq!(config.vars["LIGHT_HIBERNATE_ENABLED"], "false");
        assert!(config.warnings.is_empty());
        assert!(!config.daemon().unwrap().hibernate);
        let config = files("{}", r#"{"hibernate":{"enabled":false}}"#).unwrap();
        assert!(
            config.vars.is_empty(),
            "a project file cannot turn it off for every project"
        );
        assert!(config.daemon().unwrap().hibernate);
        assert!(
            files(r#"{"hibernate":{"enabled":"no"}}"#, "{}")
                .unwrap_err()
                .to_string()
                .contains("hibernate.enabled must be true or false")
        );
    }

    #[test]
    fn project_file_cannot_set_the_nap_settings() {
        let config = files("{}", r#"{"nap":{"enabled":false,"afterIdleMs":1}}"#).unwrap();
        assert!(config.vars.is_empty());
        assert_eq!(config.warnings.len(), 2);
        assert!(
            config
                .warnings
                .iter()
                .any(|w| w.contains("project.json: nap.enabled is ignored")),
            "{:?}",
            config.warnings
        );
    }

    #[test]
    fn daemon_settings_are_the_resolved_ones_with_defaults() {
        let config = files(r#"{"host":{"model":"worker","workerHeapMb":512}}"#, "{}").unwrap();
        assert_eq!(
            config.daemon().unwrap(),
            DaemonSettings {
                model: "worker".into(),
                sessions_per_host: 5,
                worker_heap_mb: Some(512),
                nap: NapSettings {
                    enabled: true,
                    after_idle_ms: 60_000
                },
                hibernate: true,
            }
        );
        let config = files("{}", "{}").unwrap();
        assert_eq!(
            config.daemon().unwrap(),
            DaemonSettings {
                model: "shared".into(),
                sessions_per_host: 10,
                worker_heap_mb: None,
                nap: NapSettings {
                    enabled: true,
                    after_idle_ms: 60_000
                },
                hibernate: true,
            }
        );
    }

    #[test]
    fn project_file_cannot_set_daemon_wide_values() {
        let config = files(
            r#"{"host":{"model":"worker"}}"#,
            r#"{"host":{"model":"shared","sessionsPerShard":3}}"#,
        )
        .unwrap();
        assert_eq!(config.vars["LIGHT_HOST_MODEL"], "worker");
        assert!(!config.vars.contains_key("LIGHT_SESSIONS_PER_HOST"));
        assert_eq!(config.warnings.len(), 2);
        assert!(
            config.warnings[0].contains("project.json: host.model is ignored"),
            "{:?}",
            config.warnings
        );
    }

    #[test]
    fn unknown_keys_warn_with_the_valid_ones() {
        let config = files(r#"{"host":{"sessionsPerShrd":3},"sleep":{}}"#, "{}").unwrap();
        assert!(config.vars.is_empty());
        assert_eq!(config.warnings.len(), 2);
        assert!(
            config.warnings.iter().any(|w| w.contains("user.json: unknown key host.sessionsPerShrd is ignored; valid keys: host.model, host.sessionsPerShard, host.workerHeapMb")),
            "{:?}",
            config.warnings
        );
        assert!(
            config
                .warnings
                .iter()
                .any(|w| w.contains("unknown key sleep is ignored; valid keys: host, nap, hibernate"))
        );
    }

    #[test]
    fn mistakes_in_known_keys_are_errors_naming_the_file() {
        for (text, message) in [
            ("{", "user.json: EOF while parsing an object at line 1 column 1"),
            ("[]", "user.json: expected a JSON object"),
            (r#"{"host":3}"#, "user.json: host must be an object"),
            (
                r#"{"host":{"model":"mixed"}}"#,
                "user.json: host.model must be dedicated, worker or shared",
            ),
            (
                r#"{"host":{"sessionsPerShard":0}}"#,
                "user.json: host.sessionsPerShard must be a positive integer",
            ),
            (
                r#"{"host":{"workerHeapMb":"big"}}"#,
                "user.json: host.workerHeapMb must be a positive integer",
            ),
            (
                r#"{"nap":{"enabled":"no"}}"#,
                "user.json: nap.enabled must be true or false",
            ),
            (
                r#"{"nap":{"afterIdleMs":0}}"#,
                "user.json: nap.afterIdleMs must be a positive integer",
            ),
            (
                r#"{"nap":{"afterIdleMs":"15m"}}"#,
                "user.json: nap.afterIdleMs must be a positive integer",
            ),
        ] {
            let error = files(text, "{}").unwrap_err().to_string();
            assert!(error.ends_with(message), "{error} should end with {message}");
        }
    }

    #[test]
    fn missing_files_are_fine_and_a_directory_is_not() {
        let missing = Path::new("/nonexistent/light/config.json");
        assert!(Config::read(Some(missing), missing).unwrap().vars.is_empty());
        assert!(Config::read(None, Path::new("/")).is_err());
    }
}
