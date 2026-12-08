//! Separate DEC 1004 focus reports from user input without interpreting pasted data.

const FOCUS_IN: &[u8] = b"\x1b[I";
const FOCUS_OUT: &[u8] = b"\x1b[O";
const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Input {
    Bytes(Vec<u8>),
    Focus(bool),
}

#[derive(Default)]
pub(super) struct Decoder {
    pending: Vec<u8>,
    paste: bool,
    paste_end: usize,
}

impl Decoder {
    pub(super) fn feed(&mut self, input: &[u8]) -> Vec<Input> {
        let mut events = Vec::new();
        let mut bytes = Vec::new();
        for &byte in input {
            if self.paste {
                // Forward paste immediately, but track its closing marker across reads.
                bytes.push(byte);
                if byte == PASTE_END[self.paste_end] {
                    self.paste_end += 1;
                    if self.paste_end == PASTE_END.len() {
                        self.paste = false;
                        self.paste_end = 0;
                    }
                } else {
                    self.paste_end = usize::from(byte == PASTE_END[0]);
                }
            } else if self.pending.is_empty() && byte != 0x1b {
                bytes.push(byte);
            } else {
                self.pending.push(byte);
                match self.pending.as_slice() {
                    FOCUS_IN | FOCUS_OUT => {
                        if !bytes.is_empty() {
                            events.push(Input::Bytes(std::mem::take(&mut bytes)));
                        }
                        events.push(Input::Focus(self.pending == FOCUS_IN));
                        self.pending.clear();
                    }
                    PASTE_START => {
                        self.paste = true;
                        bytes.append(&mut self.pending);
                    }
                    prefix
                        if [FOCUS_IN, FOCUS_OUT, PASTE_START]
                            .iter()
                            .any(|seq| seq.starts_with(prefix)) => {}
                    _ if byte == 0x1b => {
                        self.pending.pop();
                        bytes.append(&mut self.pending);
                        self.pending.push(byte);
                    }
                    _ => bytes.append(&mut self.pending),
                }
            }
        }
        if !bytes.is_empty() {
            events.push(Input::Bytes(bytes));
        }
        events
    }

    /// Pi turned bracketed paste off, so a paste still open will never close.
    pub(super) fn end_paste(&mut self) {
        self.paste = false;
        self.paste_end = 0;
    }

    pub(super) fn pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub(super) fn flush(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_focus_from_keys_in_order_across_reads() {
        let mut decoder = Decoder::default();
        assert_eq!(decoder.feed(b"a\x1b["), [Input::Bytes(b"a".to_vec())]);
        assert!(decoder.pending());
        assert_eq!(
            decoder.feed(b"O\x1b[Ab\x1b[Ic"),
            [
                Input::Focus(false),
                Input::Bytes(b"\x1b[Ab".to_vec()),
                Input::Focus(true),
                Input::Bytes(b"c".to_vec()),
            ],
        );
        assert!(decoder.feed(b"\x1b").is_empty());
        assert_eq!(decoder.flush(), b"\x1b", "a lone Escape remains input");
    }

    #[test]
    fn ending_paste_mode_resumes_focus_reports() {
        let mut decoder = Decoder::default();
        decoder.feed(b"\x1b[200~lost end");
        assert_eq!(decoder.feed(b"\x1b[I"), [Input::Bytes(b"\x1b[I".to_vec())]);
        decoder.end_paste();
        assert_eq!(decoder.feed(b"\x1b[I"), [Input::Focus(true)]);
    }

    #[test]
    fn bracketed_paste_can_contain_literal_focus_reports() {
        let paste = b"\x1b[200~a\x1b[I\x1b[Ob\x1b[201~";
        let input = [paste.as_slice(), b"\x1b[I"].concat();
        for split in 0..=input.len() {
            let mut decoder = Decoder::default();
            let mut bytes = Vec::new();
            let mut focus = Vec::new();
            for event in decoder
                .feed(&input[..split])
                .into_iter()
                .chain(decoder.feed(&input[split..]))
            {
                match event {
                    Input::Bytes(chunk) => bytes.extend(chunk),
                    Input::Focus(value) => focus.push(value),
                }
            }
            assert_eq!(bytes, paste, "split at {split}");
            assert_eq!(focus, [true], "split at {split}");
        }
    }
}
