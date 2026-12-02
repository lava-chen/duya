//! Exports the canonical `protocol/v1/schema.json` and TypeScript `ts-rs`
//! bindings for `@duya/protocol`.

use std::path::PathBuf;

use kernel_protocol::ProtocolSchemaBundle;
use schemars::schema_for;
use ts_rs::TS;

fn main() {
    let schema = schema_for!(ProtocolSchemaBundle);
    let json = serde_json::to_string_pretty(&schema).expect("serialize schema");
    let out_path = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("protocol/v1/schema.json"));
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).expect("create schema dir");
    }
    std::fs::write(&out_path, format!("{json}\n")).expect("write schema.json");
    println!("wrote {}", out_path.display());

    // Keep `@duya/protocol` schema.json and TypeScript bindings in sync.
    let ts_pkg_dir = PathBuf::from("sdks/typescript/packages/protocol");
    if ts_pkg_dir.exists() {
        let ts_schema = ts_pkg_dir.join("schema.json");
        std::fs::write(&ts_schema, format!("{json}\n")).expect("write @duya/protocol schema.json");
        let gen_dir = ts_pkg_dir.join("generated");
        std::fs::create_dir_all(&gen_dir).expect("create generated dir");
        ProtocolSchemaBundle::export_all_to(&gen_dir).expect("export ts-rs bindings");
        println!("exported TypeScript bindings to {}", gen_dir.display());
    }
}
