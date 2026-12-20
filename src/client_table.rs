//! The `light ls` table.

use serde_json::Value;

/// The table fits this many columns; long folders lose their start.
pub(super) const WIDTH: usize = 80;
const SESSION_WIDTH: usize = 16;
const HEADER: [&str; 6] = ["SESSION", "FOLDER", "MODEL", "STATE", "ACTIVITY", "AGE"];

/// The header and one line per session, each at most `WIDTH` characters, with a session's reason under its row
/// when it has one (an error, or a dialog it waits on). When any session runs on a lightd of another release than
/// `release`, a last column names each session's.
pub(super) fn lines(sessions: &[Value], home: Option<&str>, release: &str) -> Vec<String> {
    let mixed = sessions.iter().any(|session| session["release"] != release);
    let mut header: Vec<String> = HEADER.map(String::from).into();
    let mut cells: Vec<Vec<String>> = sessions.iter().map(|session| row(session, home).into()).collect();
    if mixed {
        header.push("RELEASE".into());
        for (row, session) in cells.iter_mut().zip(sessions) {
            // lightds from before releases had sockets of their own do not name theirs.
            row.push(session["release"].as_str().unwrap_or("legacy").into());
        }
    }
    let mut widths: Vec<usize> = header.iter().map(String::len).collect();
    for row in &cells {
        for (width, cell) in widths.iter_mut().zip(row) {
            *width = (*width).max(cell.chars().count());
        }
    }
    let others: usize = widths.iter().enumerate().filter(|(i, _)| *i != 1).map(|(_, w)| w).sum();
    widths[1] = WIDTH
        .saturating_sub(others + 2 * (header.len() - 1))
        .max(HEADER[1].len());
    let format = |row: &[String]| {
        let mut line = String::new();
        for (i, (cell, &width)) in row.iter().zip(&widths).enumerate() {
            let cell = if i == 1 { tail(cell, width) } else { cell.clone() };
            line += &format!("{cell:width$}  ");
        }
        line.trim_end().to_owned()
    };
    let mut lines = vec![format(&header)];
    for (row, session) in cells.iter().zip(sessions) {
        lines.push(format(row));
        // Why it is where it is: the error Pi reported, or the dialog it waits on.
        if let Some(reason) = session["reason"].as_str() {
            let prefix = format!("  {}: ", session["activity"].as_str().unwrap_or(""));
            let reason = first_line(reason);
            if !reason.is_empty() {
                let room = WIDTH.saturating_sub(prefix.chars().count()).max(1);
                lines.push(format!("{prefix}{}", head(&reason, room)));
            }
        }
    }
    lines
}

/// A reason's first non-blank line with control characters (escape sequences, tabs) made spaces. It is Pi's error
/// text, which can be an API's response body or an extension's message, and is printed to the user's terminal.
fn first_line(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("");
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(if c.is_control() { ' ' } else { c });
            continue;
        }
        // Drop a terminal escape whole, as a terminal would act on it: CSI (`ESC [` … final byte), OSC (`ESC ]` …
        // BEL or `ESC \`), or ESC and the one character after it.
        match chars.next() {
            Some('[') => {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\x07' || (c == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

fn row(session: &Value, home: Option<&str>) -> [String; 6] {
    let text = |key: &str| session[key].as_str().unwrap_or("").to_owned();
    let mut label = session["number"].as_u64().map(|n| n.to_string()).unwrap_or_default();
    if let Some(name) = session["name"].as_str() {
        label = format!("{label} {name}");
    }
    let cwd = text("cwd");
    let folder = match home.and_then(|home| cwd.strip_prefix(home)) {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("~{rest}"),
        _ => cwd,
    };
    [
        head(&label, SESSION_WIDTH),
        folder,
        text("model"),
        text("renderer"),
        text("activity"),
        age(session["age"].as_u64().unwrap_or(0)),
    ]
}

// shortcut: counts chars, not display width, so wide characters overflow the column; measure width if that matters.
fn head(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_owned();
    }
    text.chars().take(width - 1).chain(['…']).collect()
}

fn tail(text: &str, width: usize) -> String {
    let count = text.chars().count();
    if count <= width {
        return text.to_owned();
    }
    std::iter::once('…')
        .chain(text.chars().skip(count - width + 1))
        .collect()
}

fn age(seconds: u64) -> String {
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m", seconds / 60),
        3600..86400 => format!("{}h", seconds / 3600),
        _ => format!("{}d", seconds / 86400),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn table_fits_eighty_columns_and_drops_the_start_of_long_folders() {
        let sessions = [
            json!({"number":1, "name":null, "cwd":"/home/me/code/light", "model":"shared", "renderer":"awake",
                "activity":"working", "age":42, "release":"1.0"}),
            json!({"number":12, "name":"a name longer than sixteen", "cwd":"/srv/a/very/long/path/that/cannot/possibly/fit/in/the/folder/column",
                "model":"dedicated", "renderer":"napped", "activity":"idle", "age":7300, "release":"1.0"}),
            json!({"number":3, "name":"x", "cwd":"/home/me", "model":"worker", "renderer":"starting",
                "activity":"unknown", "age":200000, "release":"1.0"}),
        ];
        let lines = lines(&sessions, Some("/home/me"), "1.0");
        assert_eq!(
            lines,
            [
                "SESSION           FOLDER                      MODEL      STATE     ACTIVITY  AGE",
                "1                 ~/code/light                shared     awake     working   42s",
                "12 a name longe…  …/fit/in/the/folder/column  dedicated  napped    idle      2h",
                "3 x               ~                           worker     starting  unknown   2d",
            ]
        );
        assert!(lines.iter().all(|line| line.chars().count() <= WIDTH));
    }

    #[test]
    fn a_session_with_a_reason_shows_it_under_its_row() {
        let sessions = [
            json!({"number":1, "name":null, "cwd":"/home/me/a", "model":"shared", "renderer":"napped",
                "activity":"error", "reason":"API Error: Connection refused (ECONNREFUSED)", "age":90, "release":"1.0"}),
            json!({"number":2, "name":null, "cwd":"/home/me/b", "model":"shared", "renderer":"awake",
                "activity":"idle", "age":90, "release":"1.0"}),
        ];
        let lines = lines(&sessions, Some("/home/me"), "1.0");
        assert_eq!(lines.len(), 4, "{lines:?}");
        assert!(lines[1].starts_with("1 ") && lines[1].contains("error "), "{lines:?}");
        assert_eq!(lines[2], "  error: API Error: Connection refused (ECONNREFUSED)");
        assert!(lines[3].starts_with("2 ") && lines[3].contains("idle "), "{lines:?}");
        assert!(lines.iter().all(|line| line.chars().count() <= WIDTH));
    }

    #[test]
    fn a_long_reason_is_one_line_of_printable_text() {
        let reason = format!(
            "\n  429 {{\"error\": \"\x1b[1;31mrate limited\x1b[0m \x1b]8;;https://x\x07link\x1b]8;;\x1b\\ {}\"}}\nat stack (x.js:1)",
            "x".repeat(200)
        );
        let sessions = [
            json!({"number":1, "name":null, "cwd":"/a", "model":"shared", "renderer":"napped",
            "activity":"error", "reason":reason, "age":1, "release":"1.0"}),
        ];
        let lines = lines(&sessions, None, "1.0");
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(
            lines[2].starts_with("  error: 429 {\"error\": \"rate limited link xxx"),
            "{lines:?}"
        );
        assert!(lines[2].ends_with('…'), "{lines:?}");
        assert_eq!(lines[2].chars().count(), WIDTH);
        assert!(!lines[2].chars().any(char::is_control), "{lines:?}");
    }

    #[test]
    fn sessions_of_other_releases_add_a_release_column() {
        let sessions = [
            json!({"number":1, "cwd":"/a", "model":"worker", "renderer":"awake", "activity":"idle", "age":1, "release":"1.0"}),
            json!({"number":2, "cwd":"/b", "model":"worker", "renderer":"awake", "activity":"idle", "age":1, "release":"0.9"}),
            json!({"number":3, "cwd":"/c", "model":"dedicated", "renderer":"awake", "activity":"idle", "age":1, "release":null}),
        ];
        let lines = lines(&sessions, None, "1.0");
        assert_eq!(lines[0].split_whitespace().last(), Some("RELEASE"));
        assert_eq!(
            lines[1..]
                .iter()
                .map(|line| line.split_whitespace().last().unwrap())
                .collect::<Vec<_>>(),
            ["1.0", "0.9", "legacy"]
        );
        assert!(lines.iter().all(|line| line.chars().count() <= WIDTH));
        assert!(!self::lines(&sessions[..1], None, "1.0")[0].contains("RELEASE"));
    }

    #[test]
    fn home_is_only_abbreviated_at_a_path_boundary() {
        let session = json!({"number":1, "cwd":"/home/meadow"});
        assert_eq!(row(&session, Some("/home/me"))[1], "/home/meadow");
        assert_eq!(row(&session, None)[1], "/home/meadow");
    }

    #[test]
    fn ages_use_their_largest_unit() {
        assert_eq!(
            [0, 59, 60, 3599, 3600, 86399, 86400].map(age),
            ["0s", "59s", "1m", "59m", "1h", "23h", "1d"]
        );
    }
}
