//! `nlp/lang-detect` (#2217 plan 5.1, departure 4): the `whatlang` crate, no model file.

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Detected {
    /// ISO 639-3 (whatlang's code), e.g. "eng", "spa", "deu", "por".
    pub lang: String,
    /// ISO 639-1 where one exists, else null.
    pub iso639_1: Option<String>,
    pub script: String,
    pub confidence: f64,
    pub reliable: bool,
}

fn iso1(code: &str) -> Option<&'static str> {
    Some(match code {
        "eng" => "en", "spa" => "es", "deu" => "de", "por" => "pt", "fra" => "fr", "ita" => "it", "nld" => "nl",
        "cat" => "ca", "glg" => "gl", "eus" => "eu", "pol" => "pl", "ces" => "cs", "slk" => "sk", "ron" => "ro",
        "hun" => "hu", "swe" => "sv", "dan" => "da", "nob" => "nb", "fin" => "fi", "ell" => "el", "tur" => "tr",
        "rus" => "ru", "ukr" => "uk", "bul" => "bg", "srp" => "sr", "hrv" => "hr", "slv" => "sl", "lit" => "lt",
        "lav" => "lv", "est" => "et", "ara" => "ar", "heb" => "he", "pes" => "fa", "hin" => "hi", "ben" => "bn",
        "urd" => "ur", "jpn" => "ja", "kor" => "ko", "cmn" => "zh", "vie" => "vi", "tha" => "th", "ind" => "id",
        "afr" => "af", "epo" => "eo", "lat" => "la",
        _ => return None,
    })
}

pub fn detect(text: &str) -> Option<Detected> {
    let info = whatlang::detect(text)?;
    let code = info.lang().code().to_string();
    Some(Detected {
        iso639_1: iso1(&code).map(|s| s.to_string()),
        lang: code,
        script: format!("{:?}", info.script()),
        confidence: (info.confidence() * 1e4).round() / 1e4,
        reliable: info.is_reliable(),
    })
}
