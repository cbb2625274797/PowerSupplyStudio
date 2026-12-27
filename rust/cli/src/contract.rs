//! 'inspect' checks the wire contract, not just the version printed by the host.
use crate::{API_VERSION, Error, Result, args::ROUTES};
use serde_json::{Value, json};
use std::collections::HashSet;

pub fn check(doc: &Value) -> Result<usize> {
    let incompatible = || Error::http("incompatible API; use the skill bundled with this app");
    let security = json!([{"BearerAuth": []}]);
    let bearer = &doc["components"]["securitySchemes"]["BearerAuth"];
    let key = &doc["components"]["parameters"]["IdempotencyKey"];
    if doc["openapi"] != "3.1.0"
        || doc["info"]["version"] != API_VERSION
        || doc["security"] != security
        || bearer["type"] != "http"
        || bearer["scheme"] != "bearer"
        || key["name"] != "Idempotency-Key"
        || key["in"] != "header"
        || key["required"] != true
    {
        return Err(incompatible());
    }
    let mut expected = HashSet::new();
    let mut names = HashSet::new();
    for &(name, method, path) in ROUTES {
        if name == "inspect" {
            continue;
        }
        if !matches!(method, "GET" | "PUT" | "POST")
            || !names.insert(name)
            || !expected.insert((method, path))
        {
            return Err(incompatible());
        }
    }
    let paths = doc["paths"].as_object().ok_or_else(incompatible)?;
    let reference = json!({"$ref":"#/components/parameters/IdempotencyKey"});
    for (path, item) in paths {
        let mut found = false;
        for (verb, op) in item.as_object().ok_or_else(incompatible)? {
            let method = match verb.as_str() {
                "parameters" | "summary" | "servers" | "description" => continue,
                name if name.starts_with("x-") => continue,
                "get" => "GET",
                "post" => "POST",
                "put" => "PUT",
                _ => return Err(incompatible()),
            };
            if !expected.remove(&(method, path.as_str()))
                || !op["responses"]["200"].is_object()
                || op.get("security").is_some_and(|v| v != &security)
            {
                return Err(incompatible());
            }
            if method != "GET"
                && (op["requestBody"]["required"] != true
                    || !op["requestBody"]["content"]["application/json"].is_object()
                    || !op["parameters"]
                        .as_array()
                        .is_some_and(|params| params.contains(&reference)))
            {
                return Err(incompatible());
            }
            found = true;
        }
        if !found {
            return Err(incompatible());
        }
    }
    if !expected.is_empty() || names.len() != 50 {
        return Err(incompatible());
    }
    Ok(names.len())
}

pub fn live_output(state: &Value) -> Option<bool> {
    let simulated = match state["sourceKind"].as_str()? {
        "hardware" => false,
        "simulation" => true,
        _ => return None,
    };
    let id = state["sessionId"].as_str()?;
    if id.len() != 32
        || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || state["isConnected"] != true
        || state["hasTelemetry"] != true
        || state["isReplaying"] != false
        || state["isSimulated"] != simulated
    {
        return None;
    }
    state["outputOn"].as_bool()
}

pub fn inspect(state: &Value) -> Result<Value> {
    if !matches!(
        state["sourceKind"].as_str(),
        Some("none" | "simulation" | "hardware" | "replay")
    ) || !state["isConnected"].is_boolean()
        || !state["hasTelemetry"].is_boolean()
    {
        return Err(Error::http("unexpected state response"));
    }
    Ok(
        json!({"apiVersion":API_VERSION,"sourceKind":state["sourceKind"],"isConnected":state["isConnected"],
        "hasTelemetry":state["hasTelemetry"],"outputOn":live_output(state)}),
    )
}
