//! The `light attach` picker: the `light ls` table with arrow keys.

use crate::client_table;
use ratatui::DefaultTerminal;
use ratatui::crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use ratatui::layout::{Constraint, Layout};
use ratatui::style::{Style, Stylize};
use ratatui::widgets::{List, ListState, Paragraph};
use serde_json::Value;
use std::io;

/// The ID of the session the user picks, or `None` when they cancel.
pub(super) fn pick(sessions: &[Value], home: Option<&str>) -> io::Result<Option<String>> {
    let lines = client_table::lines(sessions, home);
    let mut terminal = ratatui::try_init()?;
    let picked = choose(&mut terminal, &lines);
    ratatui::try_restore()?;
    Ok(picked?.map(|row| sessions[row]["id"].as_str().unwrap_or_default().to_owned()))
}

fn choose(terminal: &mut DefaultTerminal, lines: &[String]) -> io::Result<Option<usize>> {
    let mut state = ListState::default().with_selected(Some(0));
    loop {
        terminal.draw(|frame| {
            let [title, header, list, keys] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(1),
            ])
            .areas(frame.area());
            frame.render_widget(Paragraph::new("Attach to which session?").bold(), title);
            frame.render_widget(Paragraph::new(lines[0].as_str()).dim(), header);
            let rows = List::new(lines[1..].iter().map(String::as_str)).highlight_style(Style::new().reversed());
            frame.render_stateful_widget(rows, list, &mut state);
            frame.render_widget(Paragraph::new("↑/↓ choose   Enter attach   Esc cancel").dim(), keys);
        })?;
        let Event::Key(key) = event::read()? else { continue };
        if key.kind != KeyEventKind::Press {
            continue;
        }
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => state.select_previous(),
            KeyCode::Down | KeyCode::Char('j') => state.select_next(),
            KeyCode::Enter => return Ok(state.selected().map(|row| row.min(lines.len() - 2))),
            KeyCode::Esc | KeyCode::Char('q') => return Ok(None),
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => return Ok(None),
            _ => {}
        }
    }
}
