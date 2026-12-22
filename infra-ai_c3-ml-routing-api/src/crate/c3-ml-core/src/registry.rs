//! The expert and model registry, `data/models.json` (#2217 plan 5.5), embedded at compile time.

use serde::{Deserialize, Serialize};

pub const MODELS_JSON: &str = include_str!("../../data/models.json");

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ModelFile {
    pub name: String,
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
}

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
    /// #2217 G4 the files of an onnx model (each pinned by sha256); empty for builtin, trained and proxy experts. 
    #[serde(default)]
    pub files: Vec<ModelFile>,
    /** The id a caller names as `model` (local/<id>), when the expert is a model. */
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub dimensions: Option<usize>,
    /** A proxy expert's model name at the fleet embeddings service. */
    #[serde(default)]
    pub upstream_model: Option<String>,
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
    pub fn by_id(&self, id: &str) -> Option<&Expert> {
        self.models.iter().find(|e| e.id == id)
    }
    /** The expert a caller names as `model` ("local/e5-small"). */
    pub fn by_model(&self, model: &str) -> Option<&Expert> {
        self.models.iter().find(|e| e.model_id.as_deref() == Some(model))
    }
    pub fn by_task(&self, task: &str) -> Option<&Expert> {
        self.models.iter().find(|e| e.task == task)
    }
    pub fn total_bytes(&self) -> u64 {
        self.models.iter().map(|e| e.bytes).sum()
    }
}
