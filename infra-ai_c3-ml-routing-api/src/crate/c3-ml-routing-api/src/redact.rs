//! Applies the PII engine to request bodies and puts placeholders back into answers.

use c3_ml_core::pii::{Redactor, Session};
use serde_json::Value;

pub const MEDIA_PART_TYPES: &[&str] = &["image_url", "input_audio", "file", "video_url", "input_image", "audio"];

#[derive(Default, Debug)]
pub struct Walk {
    pub media: bool,
    pub media_parts: usize,
    pub chars: usize,
    pub user_text: String,
}

fn redact_str(s: &mut String, r: &Redactor, sess: &mut Session, known: &[String], w: &mut Walk) {
    w.chars += s.chars().count();
    *s = sess.redact(r, s, known);
}

/// Chat bodies: every message content (string or text parts), tool-call arguments, and the legacy `prompt`.
pub fn chat_request(body: &mut Value, r: &Redactor, sess: &mut Session, known: &[String]) -> Walk {
    let mut w = Walk::default();
    if let Some(msgs) = body.get_mut("messages").and_then(|m| m.as_array_mut()) {
        for m in msgs {
            let is_user = m.get("role").and_then(|x| x.as_str()) == Some("user");
            match m.get_mut("content") {
                Some(Value::String(s)) => {
                    if is_user {
                        w.user_text.push_str(s);
                        w.user_text.push('\n');
                    }
                    redact_str(s, r, sess, known, &mut w);
                }
                Some(Value::Array(parts)) => {
                    for p in parts {
                        let t = p.get("type").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        if MEDIA_PART_TYPES.contains(&t.as_str()) {
                            w.media = true;
                            w.media_parts += 1;
                            continue;
                        }
                        if let Some(Value::String(s)) = p.get_mut("text") {
                            if is_user {
                                w.user_text.push_str(s);
                                w.user_text.push('\n');
                            }
                            redact_str(s, r, sess, known, &mut w);
                        }
                    }
                }
                _ => {}
            }
            if let Some(calls) = m.get_mut("tool_calls").and_then(|c| c.as_array_mut()) {
                for c in calls {
                    if let Some(Value::String(a)) = c.get_mut("function").and_then(|f| f.get_mut("arguments")) {
                        redact_str(a, r, sess, known, &mut w);
                    }
                }
            }
        }
    }
    if let Some(Value::String(p)) = body.get_mut("prompt") {
        w.user_text.push_str(p);
        redact_str(p, r, sess, known, &mut w);
    }
    w
}

/// Every string anywhere in `v` (the Decisions `state`).
pub fn all_strings(v: &mut Value, r: &Redactor, sess: &mut Session, known: &[String], w: &mut Walk) {
    match v {
        Value::String(s) => {
            w.user_text.push_str(s);
            w.user_text.push('\n');
            redact_str(s, r, sess, known, w)
        }
        Value::Array(a) => a.iter_mut().for_each(|x| all_strings(x, r, sess, known, w)),
        Value::Object(o) => o.values_mut().for_each(|x| all_strings(x, r, sess, known, w)),
        _ => {}
    }
}

pub fn restore_all(v: &mut Value, r: &Redactor, sess: &Session) {
    match v {
        Value::String(s) => *s = sess.restore(r, s),
        Value::Array(a) => a.iter_mut().for_each(|x| restore_all(x, r, sess)),
        Value::Object(o) => o.values_mut().for_each(|x| restore_all(x, r, sess)),
        _ => {}
    }
}

/// A whole (non-streamed) chat answer: message content and tool-call arguments.
pub fn chat_answer(v: &mut Value, r: &Redactor, sess: &Session) {
    if let Some(choices) = v.get_mut("choices").and_then(|c| c.as_array_mut()) {
        for c in choices {
            if let Some(m) = c.get_mut("message") {
                if let Some(content) = m.get_mut("content") {
                    restore_all(content, r, sess);
                }
                if let Some(calls) = m.get_mut("tool_calls") {
                    restore_all(calls, r, sess);
                }
            }
            if let Some(t) = c.get_mut("text") {
                restore_all(t, r, sess);
            }
        }
    }
}
