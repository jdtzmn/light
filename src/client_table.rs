//! The `light ls` table, shared with the `light attach` picker.

use serde_json::Value;

/// The table fits this many columns; long folders lose their start.
pub(super) const WIDTH: usize = 80;
const SESSION_WIDTH: usize = 16;
const HEADER: [&str; 7] = ["SESSION", "FOLDER", "MODEL", "STATE", "ACTIVITY", "ATTACHED", "AGE"];

/// The header and one line per session, each at most `WIDTH` characters.
pub(super) fn lines(sessions: &[Value], home: Option<&str>) -> Vec<String> {
    let cells: Vec<[String; 7]> = sessions.iter().map(|session| row(session, home)).collect();
    let mut widths = HEADER.map(str::len);
    for row in &cells {
        for (width, cell) in widths.iter_mut().zip(row) {
            *width = (*width).max(cell.chars().count());
        }
    }
    let others: usize = widths.iter().enumerate().filter(|(i, _)| *i != 1).map(|(_, w)| w).sum();
    widths[1] = WIDTH
        .saturating_sub(others + 2 * (HEADER.len() - 1))
        .max(HEADER[1].len());
    let header = HEADER.map(String::from);
    std::iter::once(&header)
        .chain(&cells)
        .map(|row| {
            let mut line = String::new();
            for (i, (cell, width)) in row.iter().zip(widths).enumerate() {
                let cell = if i == 1 { tail(cell, width) } else { cell.clone() };
                line += &format!("{cell:width$}  ");
            }
            line.trim_end().to_owned()
        })
        .collect()
}

fn row(session: &Value, home: Option<&str>) -> [String; 7] {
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
    let attached = if session["attached"] == true { "yes" } else { "no" };
    [
        head(&label, SESSION_WIDTH),
        folder,
        text("model"),
        text("renderer"),
        text("activity"),
        attached.into(),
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
                "activity":"working", "attached":true, "age":42}),
            json!({"number":12, "name":"a name longer than sixteen", "cwd":"/srv/a/very/long/path/that/cannot/possibly/fit/in/the/folder/column",
                "model":"dedicated", "renderer":"napped", "activity":"idle", "attached":false, "age":7300}),
            json!({"number":3, "name":"x", "cwd":"/home/me", "model":"worker", "renderer":"starting",
                "activity":"unknown", "attached":false, "age":200000}),
        ];
        let lines = lines(&sessions, Some("/home/me"));
        assert_eq!(
            lines,
            [
                "SESSION           FOLDER            MODEL      STATE     ACTIVITY  ATTACHED  AGE",
                "1                 ~/code/light      shared     awake     working   yes       42s",
                "12 a name longe…  …e/folder/column  dedicated  napped    idle      no        2h",
                "3 x               ~                 worker     starting  unknown   no        2d",
            ]
        );
        assert!(lines.iter().all(|line| line.chars().count() <= WIDTH));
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
