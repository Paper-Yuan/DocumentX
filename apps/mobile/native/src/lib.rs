use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::ffi::{c_char, CString};
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

// Always use the datagram source. A beacon cannot redirect to an arbitrary URL.
fn endpoint(ip: Ipv4Addr, port: u16) -> Option<String> {
    if !ip.is_private() || port == 0 {
        return None;
    }
    Some(format!("https://{ip}:{port}/portal"))
}

fn decode(data: &[u8], ip: Ipv4Addr) -> Option<(String, String)> {
    let v: Value = serde_json::from_slice(data).ok()?;
    if v["type"] != "safedrop_beacon" || v["device_type"] != "pc" {
        return None;
    }
    let port = match v.get("tlsPort") {
        Some(p) => u16::try_from(p.as_u64()?).ok()?,
        None => u16::try_from(v["port"].as_u64()?).ok()?.checked_add(1)?,
    };
    let name = v["name"]
        .as_str()?
        .chars()
        .filter(|c| !c.is_control())
        .take(48)
        .collect();
    Some((endpoint(ip, port)?, name))
}

const SCAN_TIMEOUT: Duration = Duration::from_millis(3800);
const READ_TIMEOUT: Duration = Duration::from_millis(100);
const IDLE_AFTER_FIRST: Duration = Duration::from_millis(400);

fn scan_done(
    start: Instant,
    now: Instant,
    last_new_device: Option<Instant>,
    count: usize,
) -> bool {
    now.duration_since(start) >= SCAN_TIMEOUT
        || count >= 64
        || last_new_device
            .map(|at| now.duration_since(at) >= IDLE_AFTER_FIRST)
            .unwrap_or(false)
}

fn scan() -> std::io::Result<Value> {
    let sock = UdpSocket::bind("0.0.0.0:8890")?;
    sock.set_read_timeout(Some(READ_TIMEOUT))?;
    let mut devices = BTreeMap::new();
    let mut packet = [0; 2048];
    let start = Instant::now();
    let mut last_new_device: Option<Instant> = None;
    while !scan_done(start, Instant::now(), last_new_device, devices.len()) {
        match sock.recv_from(&mut packet) {
            Ok((n, SocketAddr::V4(addr))) => {
                if let Some((url, name)) = decode(&packet[..n], *addr.ip()) {
                    if devices.insert(url, name).is_none() {
                        last_new_device = Some(Instant::now());
                    }
                }
            }
            Ok(_) => (),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                ()
            }
            Err(e) => return Err(e),
        }
    }
    Ok(json!(devices))
}

#[no_mangle]
pub extern "C" fn discover() -> *mut c_char {
    match scan().ok().and_then(|v| CString::new(v.to_string()).ok()) {
        Some(s) => s.into_raw(),
        None => std::ptr::null_mut(),
    }
}

/// # Safety
/// The pointer must be a live result of discover and freed exactly once.
#[no_mangle]
pub unsafe extern "C" fn release_devices(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(CString::from_raw(ptr));
    }
}

#[test]
fn beacon_contract() {
    let ip = Ipv4Addr::new(192, 168, 2, 3);
    let mut v = json!({"type":"safedrop_beacon","device_type":"pc","name":"电脑","port":8899,"ip":"8.8.8.8"});
    assert_eq!(
        decode(v.to_string().as_bytes(), ip).unwrap().0,
        "https://192.168.2.3:8900/portal"
    );
    v["tlsPort"] = json!(9443);
    assert_eq!(
        decode(v.to_string().as_bytes(), ip).unwrap().0,
        "https://192.168.2.3:9443/portal"
    );
    v["tlsPort"] = Value::Null;
    assert!(decode(v.to_string().as_bytes(), ip).is_none());
    assert!(endpoint(Ipv4Addr::LOCALHOST, 8900).is_none());
    assert!(decode(b"bad", ip).is_none());
}

#[test]
fn scan_returns_after_a_short_idle_once_a_device_is_seen() {
    let start = Instant::now();
    assert!(!scan_done(start, start, None, 0));
    assert!(!scan_done(
        start,
        start + Duration::from_millis(3799),
        None,
        0
    ));
    assert!(scan_done(
        start,
        start + Duration::from_millis(3800),
        None,
        0
    ));

    let first = start + Duration::from_millis(1000);
    assert!(!scan_done(
        start,
        first + Duration::from_millis(399),
        Some(first),
        1
    ));
    assert!(scan_done(
        start,
        first + IDLE_AFTER_FIRST,
        Some(first),
        1
    ));
    assert!(scan_done(
        start,
        first + Duration::from_millis(10),
        Some(first),
        64
    ));
}
