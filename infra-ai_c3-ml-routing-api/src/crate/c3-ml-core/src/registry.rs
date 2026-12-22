//! The expert and model registry, `data/models.json` (#2217 plan 5.5), embedded at compile time.

use serde::{Deserialize, Serialize};

pub const MODELS_JSON: &str = include_str!("../../data/models.json");

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Expert {
    pub id: String,
    pub label: String,
    pub tier: String,
    pub task: String,
    pub runtime: String,
    pub url: Option<String>,
    pub sha256: Option<String>,
    pub bytes: u64,
    pub licence: String,
    pub device: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Registry {
    pub version: u32,
    pub models: Vec<Expert>,
}

impl Registry {
    pub fn declared() -> Registry {
        serde_json::from_str(MODELS_JSON).expect("data/models.json parses (tested)")
    }
    pub fn by_task(&self, task: &str) -> Option<&Expert> {
        self.models.iter().find(|e| e.task == task)
    }
    pub fn total_bytes(&self) -> u64 {
        self.models.iter().map(|e| e.bytes).sum()
    }
}
