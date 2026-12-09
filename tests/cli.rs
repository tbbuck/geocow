use std::io::Write;
use std::process::{Command, Stdio};

fn geocow_bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_geocow"))
}

fn geocow_with_stdin(args: &[&str], stdin_data: &str) -> std::process::Output {
    let mut child = geocow_bin()
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("failed to spawn geocow");

    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin_data.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn startup_fails_without_grid_files() {
    let temp = std::env::temp_dir().join("geocow_test_no_grid");
    std::fs::create_dir_all(&temp).unwrap();

    let output = geocow_bin()
        // Point grid search at an empty directory so files aren't found
        .env("GEOCOW_GRID_DIR", &temp)
        // Clear CWD-relative search by running from the temp dir
        .current_dir(&temp)
        .output()
        .expect("failed to execute geocow");

    let code = output.status.code().expect("process should have exit code");
    assert_eq!(code, 2, "expected exit code 2 for missing grid files");

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("OSTN15"),
        "stderr should mention OSTN15, got:\n{stderr}"
    );
    assert!(
        stderr.contains(".gsb"),
        "stderr should mention .gsb files, got:\n{stderr}"
    );
    assert!(
        stderr.contains("Ordnance Survey") || stderr.contains("GEOCOW_GRID_DIR"),
        "stderr should hint at how to obtain/configure grid files, got:\n{stderr}"
    );
}

#[test]
fn help_works_with_valid_grid() {
    let output = geocow_bin()
        .arg("--help")
        .output()
        .expect("failed to execute geocow");

    let code = output.status.code().expect("process should have exit code");
    assert_eq!(code, 0, "expected exit code 0 for --help");

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("geocow"),
        "help output should contain 'geocow', got:\n{stdout}"
    );
}

#[test]
#[cfg(all(feature = "serve", feature = "map"))]
fn help_lists_every_subcommand() {
    let output = geocow_bin().arg("--help").output().unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    for sub in ["transform", "serve", "map"] {
        assert!(
            stdout.contains(sub),
            "--help should list `{sub}`:\n{stdout}"
        );
    }
}

// ---------------------------------------------------------------
// serve — options
// ---------------------------------------------------------------

#[test]
#[cfg(feature = "serve")]
fn serve_help_documents_the_share_limit_env_var() {
    let output = geocow_bin().args(["serve", "--help"]).output().unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("--max-share-bytes") && stdout.contains("GEOCOW_MAX_SHARE_BYTES"),
        "serve --help should document the share limit:\n{stdout}"
    );
}

#[test]
#[cfg(feature = "serve")]
fn serve_rejects_a_zero_share_limit_from_the_env() {
    // Refused at argument parsing, before anything binds a port.
    let output = geocow_bin()
        .arg("serve")
        .env("GEOCOW_MAX_SHARE_BYTES", "0")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("max-share-bytes"),
        "error should name the bad option:\n{stderr}"
    );
}

/// Start `geocow serve` on an ephemeral port with `envs`, wait until it is
/// listening (or has died), then stop it. Returns whether it got that far,
/// and its stderr for the failure message.
#[cfg(feature = "serve")]
fn serve_until_listening(envs: &[(&str, &std::ffi::OsStr)]) -> (bool, String) {
    use std::io::{BufRead, BufReader};
    let mut cmd = geocow_bin();
    cmd.args(["serve", "--bind", "127.0.0.1:0"])
        .env("RUST_LOG", "geocow=info")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().unwrap();
    let stdout = BufReader::new(child.stdout.take().unwrap());
    let listening = stdout
        .lines()
        .map_while(Result::ok)
        .any(|line| line.contains("listening"));
    child.kill().ok();
    let output = child.wait_with_output().unwrap();
    (
        listening,
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
#[cfg(feature = "serve")]
fn serve_starts_with_blank_share_settings_from_the_env() {
    // compose.yaml passes "" for anything left out of .env; that must mean
    // "the default", not a parse error that stops the server.
    let blank = std::ffi::OsStr::new("");
    // The blank share dir means a temp one; the kill below skips its cleanup,
    // so give it a TMPDIR of our own to remove.
    let tmp = std::env::temp_dir().join(format!("geocow-cli-tmp-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).unwrap();
    let (listening, stderr) = serve_until_listening(&[
        ("GEOCOW_MAX_SHARE_BYTES", blank),
        ("GEOCOW_SHARE_DIR", blank),
        ("TMPDIR", tmp.as_os_str()),
    ]);
    let made_one = std::fs::read_dir(&tmp).unwrap().count() == 1;
    std::fs::remove_dir_all(&tmp).unwrap();
    assert!(listening, "server should start; stderr:\n{stderr}");
    assert!(
        made_one,
        "a blank GEOCOW_SHARE_DIR should mean a temp directory"
    );
}

#[test]
#[cfg(feature = "serve")]
fn serve_wipes_old_shares_from_the_share_dir_on_startup() {
    let dir = std::env::temp_dir().join(format!("geocow-cli-shares-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let stale = dir.join("6f9619ff-8b86-4011-b42d-00c04fc964ff");
    std::fs::write(&stale, "from a previous run").unwrap();
    let keep = dir.join("README");
    std::fs::write(&keep, "not a share").unwrap();

    let (listening, stderr) = serve_until_listening(&[("GEOCOW_SHARE_DIR", dir.as_os_str())]);
    assert!(listening, "server should start; stderr:\n{stderr}");
    assert!(
        !stale.exists(),
        "a share from a previous run should be wiped"
    );
    assert!(keep.exists(), "files that aren't shares must be left alone");
    std::fs::remove_dir_all(&dir).unwrap();
}

// ---------------------------------------------------------------
// map — open geometry on a geocow map
// ---------------------------------------------------------------

#[test]
#[cfg(feature = "map")]
fn map_print_emits_an_inline_share_url() {
    let output = geocow_with_stdin(
        &["map", "--print", "--url", "http://maps.example.test/"],
        "POINT(-1.54 53.79)",
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let payload = url
        .strip_prefix("http://maps.example.test/#d=")
        .unwrap_or_else(|| panic!("unexpected url: {url}"));
    assert_eq!(
        geocow::sharelink::decode_share_payload(payload).unwrap(),
        "POINT(-1.54 53.79)"
    );
}

#[test]
#[cfg(feature = "map")]
fn map_reads_a_file_argument() {
    let path = std::env::temp_dir().join("geocow_map_test.wkt");
    std::fs::write(&path, "POINT(1 52)\n").unwrap();
    let output = geocow_bin()
        .args(["map", "--print", "--url", "http://x.test"])
        .arg(&path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).starts_with("http://x.test/#d="));
}

#[test]
#[cfg(feature = "map")]
fn map_rejects_unparseable_input_before_opening_anything() {
    let output = geocow_with_stdin(&["map", "--print"], "NOT_VALID_GEOMETRY");
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty(), "no URL should be printed");
}

#[test]
#[cfg(feature = "map")]
fn map_rejects_empty_input() {
    let output = geocow_with_stdin(&["map", "--print"], "  \n");
    assert_eq!(output.status.code(), Some(1));
}

// ---------------------------------------------------------------
// Transform CLI subcommand
// ---------------------------------------------------------------

#[test]
fn transform_wkt_point_to_27700() {
    let output = geocow_with_stdin(&["transform", "--to", "27700"], "POINT(-1.54 53.79)");

    assert!(output.status.success(), "expected success");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    assert!(
        trimmed.starts_with("POINT("),
        "expected WKT output, got: {trimmed}"
    );
    // Output should contain easting/northing values (not lat/lon)
    // -1.54, 53.79 in ETRS89 is roughly (429000, 387000) in OSGB36
    assert!(
        !trimmed.contains("-1.54"),
        "output should not contain input lon: {trimmed}"
    );
}

#[test]
fn transform_default_from_is_4258() {
    // Without --from should produce same result as --from 4258
    let without = geocow_with_stdin(&["transform", "--to", "27700"], "POINT(-1.54 53.79)");
    let with_explicit = geocow_with_stdin(
        &["transform", "--from", "4258", "--to", "27700"],
        "POINT(-1.54 53.79)",
    );

    assert!(without.status.success());
    assert!(with_explicit.status.success());
    assert_eq!(
        without.stdout, with_explicit.stdout,
        "implicit and explicit --from 4258 should produce identical output"
    );
}

#[test]
fn transform_reverse_27700_to_4258() {
    // Transform forward then reverse — result should be WKT with lat/lon
    let fwd = geocow_with_stdin(&["transform", "--to", "27700"], "POINT(-1.54 53.79)");
    assert!(fwd.status.success());
    let osgb_wkt = String::from_utf8_lossy(&fwd.stdout).trim().to_string();

    let rev = geocow_with_stdin(&["transform", "--from", "27700", "--to", "4258"], &osgb_wkt);
    assert!(rev.status.success());
    let stdout = String::from_utf8_lossy(&rev.stdout);
    assert!(
        stdout.trim().starts_with("POINT("),
        "expected WKT POINT, got: {}",
        stdout.trim()
    );
}

#[test]
fn transform_geojson_autodetected() {
    let input = r#"{"type":"Point","coordinates":[-1.54,53.79]}"#;
    let output = geocow_with_stdin(&["transform", "--to", "27700"], input);

    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    assert!(
        trimmed.starts_with('{'),
        "output should be GeoJSON, got: {trimmed}"
    );
    assert!(
        trimmed.contains("coordinates"),
        "output should contain coordinates: {trimmed}"
    );
}

#[test]
fn transform_invalid_wkt_error() {
    let output = geocow_with_stdin(&["transform", "--to", "27700"], "NOT_VALID_GEOMETRY");

    assert!(!output.status.success());
    let code = output.status.code().unwrap();
    assert_eq!(code, 1, "expected exit code 1 for user error");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.is_empty(), "should have error message on stderr");
}

// ---------------------------------------------------------------
// Installed (Homebrew Cellar + symlink) layout
// ---------------------------------------------------------------

#[cfg(unix)]
mod installed_layout {
    use super::*;
    use std::path::{Path, PathBuf};

    struct LayoutTempDir(PathBuf);

    impl LayoutTempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("geocow-cli-layout-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir.canonicalize().unwrap())
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for LayoutTempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn stage_cellar_layout(root: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let cellar = root.join("Cellar/geocow/0.1.0");
        let cellar_bin = cellar.join("bin/geocow");
        std::fs::create_dir_all(cellar_bin.parent().unwrap()).unwrap();
        std::fs::copy(env!("CARGO_BIN_EXE_geocow"), &cellar_bin).unwrap();

        let grid_src =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("OSTN15_NTv2/OSTN15_NTv2_OSGBtoETRS.gsb");
        let grid_dst = cellar.join("share/geocow/OSTN15_NTv2/OSTN15_NTv2_OSGBtoETRS.gsb");
        std::fs::create_dir_all(grid_dst.parent().unwrap()).unwrap();
        std::fs::copy(grid_src, grid_dst).unwrap();

        let opt_bin = root.join("opt/bin/geocow");
        std::fs::create_dir_all(opt_bin.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&cellar_bin, &opt_bin).unwrap();

        let empty_cwd = root.join("empty-cwd");
        std::fs::create_dir_all(&empty_cwd).unwrap();

        (opt_bin, cellar.join("share/geocow"), empty_cwd)
    }

    #[test]
    fn installed_layout_finds_grid_in_share_through_symlink() {
        let tmp = LayoutTempDir::new("grid");
        let (opt_bin, _share, empty_cwd) = stage_cellar_layout(tmp.path());

        let mut child = Command::new(&opt_bin)
            .args(["transform", "--to", "27700"])
            .current_dir(&empty_cwd)
            .env_remove("GEOCOW_GRID_DIR")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("failed to spawn symlinked geocow");

        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"POINT(-1.5 52.4)\n")
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "expected exit 0, got {:?}; stderr:\n{}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("POINT(434115."),
            "expected OSGB36 point, got: {stdout}"
        );
    }

    #[test]
    #[cfg(feature = "serve")]
    fn installed_layout_serve_finds_web_dir_in_share_through_symlink() {
        use std::io::{BufRead, BufReader, Read};
        use std::net::TcpStream;

        let tmp = LayoutTempDir::new("serve");
        let (opt_bin, share, empty_cwd) = stage_cellar_layout(tmp.path());

        let web_dir = share.join("web");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(
            web_dir.join("index.html"),
            "<!doctype html><title>geocow test</title>",
        )
        .unwrap();

        struct ChildGuard(Option<std::process::Child>);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                if let Some(mut c) = self.0.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
        }

        let mut child = ChildGuard(Some(
            Command::new(&opt_bin)
                .args(["serve", "--bind", "127.0.0.1:0"])
                .current_dir(&empty_cwd)
                .env_remove("GEOCOW_GRID_DIR")
                // Also verify blank GEOCOW_WEB_DIR falls back to share/geocow/web.
                .env("GEOCOW_WEB_DIR", "")
                .env("RUST_LOG", "geocow=info")
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("failed to spawn symlinked geocow serve"),
        ));

        let stdout = BufReader::new(child.0.as_mut().unwrap().stdout.take().unwrap());
        let addr = stdout.lines().map_while(Result::ok).find_map(|line| {
            let (_, rest) = line.split_once("http://")?;
            rest.split_whitespace().next().map(str::to_string)
        });

        let body = addr.as_deref().map(|a| {
            let mut stream = TcpStream::connect(a).expect("connect to geocow serve");
            stream
                .write_all(b"GET / HTTP/1.0\r\nHost: localhost\r\n\r\n")
                .unwrap();
            let mut resp = String::new();
            stream.read_to_string(&mut resp).unwrap();
            resp
        });

        let mut proc = child.0.take().unwrap();
        let _ = proc.kill();
        let output = proc.wait_with_output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            addr.is_some(),
            "server should report listening address; stderr:\n{stderr}"
        );
        let body = body.unwrap();
        assert!(
            body.contains("<title>geocow test</title>"),
            "expected served index.html from share/geocow/web, got:\n{body}"
        );
    }
}
