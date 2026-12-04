//! cloud-xray (#1978): the fleet X-ray engines on health-core (git dependency pinned by rev). [parse] reads the one SSH answer per VM,
//! [engine] turns observations into c3-report/v1 envelopes (X-ray C3 full, per VM, per service, and the layer report).
pub mod engine;
pub mod parse;
