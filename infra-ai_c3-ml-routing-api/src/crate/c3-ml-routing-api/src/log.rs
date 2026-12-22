//! JSON-lines logging: one object per line on stdout (the fleet's log shipper takes it to OpenObserve).
//! Only the fields a call site names are written: never a prompt, an answer or a key.

use serde_json::{json, Value};
use std::io::Write;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Logger {
    sink: Arc<Mutex<Box<dyn Write + Send>>>,
}

impl Logger {
    pub fn stdout() -> Logger {
        Logger { sink: Arc::new(Mutex::new(Box::new(std::io::stdout()))) }
    }
    pub fn to(w: Box<dyn Write + Send>) -> Logger {
        Logger { sink: Arc::new(Mutex::new(w)) }
    }
    pub fn event(&self, event: &str, mut fields: Value) {
        if !fields.is_object() {
            fields = json!({ "detail": fields });
        }
        fields["ts"] = json!(crate::util::now_unix());
        fields["event"] = json!(event);
        fields["service_name"] = json!("c3-ml-routing-api");
        if let Ok(mut s) = self.sink.lock() {
            let _ = writeln!(s, "{fields}");
            let _ = s.flush();
        }
    }
}

/// A shared in-memory sink (tests capture every line the gateway writes).
#[derive(Clone, Default)]
pub struct Capture(pub Arc<Mutex<Vec<u8>>>);
impl Write for Capture {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
impl Capture {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}
