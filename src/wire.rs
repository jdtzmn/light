use serde_json::Value;
use std::io::{self, Read, Write};

pub const MAX_FRAME: usize = 1024 * 1024;
/// The version a session's hello must match. A hello with `"admin":true` is accepted at any version for the admin
/// ops (`daemons::ADMIN_OPS`), whose frames stay as they are so every release's `light` can list and control every
/// release's sessions.
pub const VERSION: u64 = 2;
/// What lightd answers a non-admin hello of another version; clients match its start, "expected hello version".
pub const HELLO_REFUSED: &str = "expected hello version 2: this lightd is from another Light version; \
    use the light installed with it, or stop it with `pkill -x lightd` (its sessions quit as with /quit)";
/// What a stopping lightd answers a create: it serves its ending sessions until they exit, and starts none.
pub const STOPPING: &str = "lightd is stopping; start the session again once it has exited";
/// The broker runs one host control per session at a time and refuses the rest with this message.
pub const BUSY: &str = "host control is busy; retry";

fn invalid(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn length(header: [u8; 4]) -> io::Result<usize> {
    let size = u32::from_be_bytes(header) as usize;
    if size == 0 || size > MAX_FRAME {
        return Err(invalid("invalid light frame length"));
    }
    Ok(size)
}

fn payload(bytes: &[u8]) -> io::Result<Value> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| invalid("invalid light JSON"))?;
    if value.get("op").and_then(Value::as_str).is_none() {
        return Err(invalid("expected a light object with an op"));
    }
    Ok(value)
}

pub fn read_frame(reader: &mut impl Read) -> io::Result<Option<Value>> {
    let mut header = [0; 4];
    loop {
        match reader.read(&mut header[..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    reader.read_exact(&mut header[1..])?;
    let mut bytes = vec![0; length(header)?];
    reader.read_exact(&mut bytes)?;
    payload(&bytes).map(Some)
}

pub fn encode(value: &Value) -> io::Result<Vec<u8>> {
    if value.get("op").and_then(Value::as_str).is_none() {
        return Err(invalid("expected a light object with an op"));
    }
    struct Limit(Vec<u8>);
    impl Write for Limit {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.0.len() + bytes.len() > MAX_FRAME + 4 {
                return Err(invalid("light frame exceeds maximum length"));
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut limited = Limit(vec![0; 4]);
    serde_json::to_writer(&mut limited, value)?;
    let header = ((limited.0.len() - 4) as u32).to_be_bytes();
    limited.0[..4].copy_from_slice(&header);
    Ok(limited.0)
}

pub fn write_frame(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    writer.write_all(&encode(value)?)
}

#[derive(Default)]
pub(crate) struct Decoder {
    header: [u8; 4],
    header_len: usize,
    bytes: Vec<u8>,
    size: usize,
}

impl Decoder {
    pub(crate) fn partial(&self) -> bool {
        self.header_len != 0
    }

    pub(crate) fn read(&mut self, input: &mut &[u8]) -> io::Result<Option<Value>> {
        if self.header_len < self.header.len() {
            let count = input.len().min(self.header.len() - self.header_len);
            self.header[self.header_len..self.header_len + count].copy_from_slice(&input[..count]);
            self.header_len += count;
            *input = &input[count..];
            if self.header_len < self.header.len() {
                return Ok(None);
            }
            self.size = length(self.header)?;
        }
        let count = input.len().min(self.size - self.bytes.len());
        self.bytes.extend_from_slice(&input[..count]);
        *input = &input[count..];
        if self.bytes.len() < self.size {
            return Ok(None);
        }
        let value = payload(&self.bytes)?;
        *self = Self::default();
        Ok(Some(value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_split_round_trips_multiple_frames() {
        let a = json!({"op":"input", "data":"🎉"});
        let b = json!({"op":"hello", "version":VERSION});
        let mut bytes = encode(&a).unwrap();
        bytes.extend(encode(&b).unwrap());
        for split in 0..=bytes.len() {
            let mut decoder = Decoder::default();
            let mut received = Vec::new();
            for mut chunk in [&bytes[..split], &bytes[split..]] {
                while !chunk.is_empty() {
                    received.extend(decoder.read(&mut chunk).unwrap());
                }
            }
            assert_eq!(received, [a.clone(), b.clone()]);
        }
    }

    #[test]
    fn enforces_bounds_before_receiving_payload() {
        for size in [0, MAX_FRAME + 1, u32::MAX as usize] {
            let header = (size as u32).to_be_bytes();
            let mut decoder = Decoder::default();
            assert!(decoder.read(&mut &header[..]).is_err());
            assert_eq!(decoder.bytes.capacity(), 0);
            assert!(read_frame(&mut &header[..]).is_err());
        }
        assert!(encode(&json!({"op":"payload", "bytes":"a".repeat(MAX_FRAME)})).is_err());
        assert!(encode(&json!(["no op"])).is_err());
    }
}
