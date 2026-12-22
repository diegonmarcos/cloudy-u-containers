//! Writes (PUT /v1/switches) need the fleet bearer, on the mesh too, verified
//! by the fleet's verifier (infra-sec_introspect-proxy `/auth`). Fail closed: no
//! header, a non-2xx answer or no answer at all refuses.

use std::time::Duration;

pub async fn verify(http: &reqwest::Client, verify_url: &str, authorization: Option<&str>) -> bool {
    let Some(h) = authorization.filter(|h| h.len() > 7 && h.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("bearer "))) else {
        return false;
    };
    match http
        .get(verify_url)
        .header("Authorization", h)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        Ok(r) => r.status().is_success(),
        Err(_) => false,
    }
}
