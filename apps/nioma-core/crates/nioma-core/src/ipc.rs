//! 传输编解码：stdio 行分隔 JSON（与现有 Node Headless stdio 兼容）与 UDS 长度前缀帧
//! （`[u32 BE length][u8 flags][payload]`，flags=0 为 UTF-8 JSON）。

use nioma_protocol::MAX_FRAME_BYTES;
use serde_json::Value;
use std::io;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

#[derive(Debug)]
pub enum CodecError {
    Io(io::Error),
    TooLarge(usize),
    UnsupportedFlag(u8),
    InvalidJson(String),
}

impl std::fmt::Display for CodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(err) => write!(f, "io error: {err}"),
            Self::TooLarge(size) => write!(f, "frame too large: {size}"),
            Self::UnsupportedFlag(flag) => write!(f, "unsupported frame flag: {flag}"),
            Self::InvalidJson(detail) => write!(f, "invalid json payload: {detail}"),
        }
    }
}

impl From<io::Error> for CodecError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

/// 行分隔 JSON 读取器（stdin / 测试内存流）。
pub struct LineReader<R> {
    inner: BufReader<R>,
    buffer: String,
}

impl<R: AsyncRead + Unpin> LineReader<R> {
    pub fn new(reader: R) -> Self {
        Self {
            inner: BufReader::new(reader),
            buffer: String::new(),
        }
    }

    /// 返回下一条非空消息文本；EOF 时返回 None。
    pub async fn next_line(&mut self) -> Result<Option<String>, CodecError> {
        loop {
            self.buffer.clear();
            let read = self.inner.read_line(&mut self.buffer).await?;
            if read == 0 {
                return Ok(None);
            }
            let trimmed = self.buffer.trim();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed.to_string()));
            }
        }
    }

    pub async fn next_value(&mut self) -> Result<Option<Value>, CodecError> {
        match self.next_line().await? {
            None => Ok(None),
            Some(line) => serde_json::from_str::<Value>(&line)
                .map(Some)
                .map_err(|err| CodecError::InvalidJson(err.to_string())),
        }
    }
}

pub async fn write_line<W: AsyncWrite + Unpin>(writer: &mut W, value: &Value) -> io::Result<()> {
    let mut payload =
        serde_json::to_vec(value).map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    payload.push(b'\n');
    writer.write_all(&payload).await?;
    writer.flush().await
}

/// 读取一个长度前缀帧；EOF（连接正常关闭）返回 None。
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<Value>, CodecError> {
    let mut header = [0u8; 5];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(CodecError::Io(err)),
    }
    let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let flags = header[4];
    if length > MAX_FRAME_BYTES {
        return Err(CodecError::TooLarge(length));
    }
    if flags != 0 {
        return Err(CodecError::UnsupportedFlag(flags));
    }
    if length == 0 {
        return Err(CodecError::InvalidJson("empty frame".to_string()));
    }
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload).await?;
    serde_json::from_slice::<Value>(&payload)
        .map(Some)
        .map_err(|err| CodecError::InvalidJson(err.to_string()))
}

pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    value: &Value,
) -> Result<(), CodecError> {
    let payload =
        serde_json::to_vec(value).map_err(|err| CodecError::InvalidJson(err.to_string()))?;
    if payload.len() > MAX_FRAME_BYTES {
        return Err(CodecError::TooLarge(payload.len()));
    }
    let length = (payload.len() as u32).to_be_bytes();
    let mut frame = Vec::with_capacity(payload.len() + 5);
    frame.extend_from_slice(&length);
    frame.push(0);
    frame.extend_from_slice(&payload);
    writer.write_all(&frame).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn line_round_trip_skips_blank_lines() {
        let input = b"\n{\"id\":1,\"method\":\"core.ping\"}\n\n{\"id\":2,\"method\":\"health\"}\n";
        let mut reader = LineReader::new(&input[..]);
        let first = reader.next_value().await.unwrap().unwrap();
        assert_eq!(first["method"], "core.ping");
        let second = reader.next_value().await.unwrap().unwrap();
        assert_eq!(second["method"], "health");
        assert!(reader.next_value().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn line_rejects_invalid_json() {
        let mut reader = LineReader::new(&b"not json\n"[..]);
        let error = reader.next_value().await.unwrap_err();
        assert!(matches!(error, CodecError::InvalidJson(_)));
    }

    #[tokio::test]
    async fn frame_round_trip_matches_layout() {
        let mut buffer: Vec<u8> = Vec::new();
        let value = json!({"id": "1", "method": "core.ping", "params": {"x": 1}});
        write_frame(&mut buffer, &value).await.unwrap();
        // 头部：[u32 BE length][flags=0]
        let length = u32::from_be_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]);
        assert_eq!(length as usize, buffer.len() - 5);
        assert_eq!(buffer[4], 0);
        let mut cursor = &buffer[..];
        let decoded = read_frame(&mut cursor).await.unwrap().unwrap();
        assert_eq!(decoded, value);
        // 再次读取遇到 EOF 返回 None（连接关闭）
        assert!(read_frame(&mut cursor).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn frame_rejects_too_large_payload() {
        let header = [0xff, 0xff, 0xff, 0xff, 0];
        let mut cursor = &header[..];
        let error = read_frame(&mut cursor).await.unwrap_err();
        assert!(matches!(error, CodecError::TooLarge(_)));
    }

    #[tokio::test]
    async fn frame_rejects_unknown_flag() {
        let payload = br#"{"id":"1"}"#;
        let mut frame = Vec::new();
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.push(2);
        frame.extend_from_slice(payload);
        let mut cursor = &frame[..];
        let error = read_frame(&mut cursor).await.unwrap_err();
        assert!(matches!(error, CodecError::UnsupportedFlag(2)));
    }

    #[tokio::test]
    async fn frame_rejects_truncated_body() {
        let mut frame = Vec::new();
        frame.extend_from_slice(&100u32.to_be_bytes());
        frame.push(0);
        frame.extend_from_slice(b"short");
        let mut cursor = &frame[..];
        let error = read_frame(&mut cursor).await.unwrap_err();
        assert!(matches!(error, CodecError::Io(_)));
    }
}
