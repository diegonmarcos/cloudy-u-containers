//! c3-ml-core (#2217): the C3 ML Routing library. No HTTP: schema types, the featurizer, the linear classifier and its
//! trainer, the PII engine, the prompt guard, language detection, the escalation gate and the expert registry.
//! The gateway binary (c3-ml-routing-api) and the shared golden files (data/route-cases.json) sit on top of it.

pub mod classifier;
pub mod featurizer;
pub mod guard;
pub mod lang;
pub mod metagate;
pub mod murmur;
pub mod pii;
pub mod registry;
pub mod route;
