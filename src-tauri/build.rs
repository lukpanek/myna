use std::{env, path::PathBuf, process::Command};

fn main() {
  if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
    build_native();
  }
  tauri_build::build()
}

/// Compiles the Swift sources in native/ into a static library linked into the app.
fn build_native() {
  let srcs = ["native/speech.swift", "native/summary.swift"];
  for src in srcs {
    println!("cargo:rerun-if-changed={src}");
  }
  let out = PathBuf::from(env::var("OUT_DIR").unwrap());
  let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
    "aarch64" => "arm64",
    other => other,
  }
  .to_owned();
  // Same floor as bundle.macOS.minimumSystemVersion; macOS 26 APIs are checked at runtime.
  let target = format!("{arch}-apple-macos13.0");
  let mut swiftc = Command::new("xcrun");
  swiftc.args(["swiftc", "-parse-as-library", "-emit-library", "-static", "-module-name", "MynaSpeech"]);
  swiftc.args(["-target", &target, "-o"]).arg(out.join("libmyna_speech.a")).args(srcs);
  if env::var("PROFILE").as_deref() == Ok("release") {
    swiftc.arg("-O");
  }
  let status = swiftc.status().expect("failed to run swiftc");
  assert!(status.success(), "swiftc failed for {srcs:?}");

  println!("cargo:rustc-link-search=native={}", out.display());
  println!("cargo:rustc-link-lib=static=myna_speech");
  // Swift runtime: the OS copy at run time, the SDK stubs and toolchain compatibility libs at link time.
  let sdk = xcrun(&["--sdk", "macosx", "--show-sdk-path"]);
  println!("cargo:rustc-link-search=native={sdk}/usr/lib/swift");
  let swiftc_path = PathBuf::from(xcrun(&["--find", "swiftc"]));
  if let Some(toolchain) = swiftc_path.parent().and_then(|bin| bin.parent()) {
    println!("cargo:rustc-link-search=native={}", toolchain.join("lib/swift/macosx").display());
  }
  println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
  for framework in ["Foundation", "AVFoundation", "Speech"] {
    println!("cargo:rustc-link-lib=framework={framework}");
  }
  // Absent before macOS 26; summary.swift checks availability at run time.
  println!("cargo:rustc-link-arg=-Wl,-weak_framework,FoundationModels");
}

fn xcrun(args: &[&str]) -> String {
  let output = Command::new("xcrun").args(args).output().expect("failed to run xcrun");
  String::from_utf8(output.stdout).unwrap().trim().to_owned()
}
