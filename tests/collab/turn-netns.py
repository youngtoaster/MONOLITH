#!/usr/bin/env python3
"""Disposable Linux namespace test of real coturn UDP and certificate-validated TLS.
Run only on an expendable passwordless-sudo runner. No internet relay or credentials.
Requires: coturn, iproute2, socat, libnss3-tools, openssl, Node dependencies,
and Python Playwright with a local Chromium executable.
"""

import os
from pathlib import Path
import pwd
import secrets
import shutil
import subprocess
import socket
import json
import re
import urllib.parse
import urllib.request
import sys
import tempfile
import time
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
USER = pwd.getpwuid(os.getuid()).pw_name
HOST = "192.0.2.1"
DOMAIN = "relay.studio.test"
PORT = 3000
ORIGIN = f"http://127.0.0.1:{PORT}"
LIMIT = 25_000

CAPTURE = """
(() => {
  const Original = window.RTCPeerConnection;
  const connections = [];
  window.RTCPeerConnection = class extends Original {
    constructor(config) {
      super(config);
      connections.push(this);
    }
  };
  window.relayProof = async () => {
    const pc = connections[0];
    if (connections.length !== 1 || !pc || pc.connectionState !== 'connected') return null;
    const stats = await pc.getStats();
    const tr = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
    const pair = tr && stats.get(tr.selectedCandidatePairId);
    const dc = [...stats.values()].find(s => s.type === 'data-channel' && s.label === 'monolith-presence-v1');
    if (!pair || !dc) return null;
    const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
    return { local: local?.candidateType, remote: remote?.candidateType, relay: local?.relayProtocol,
      state: pair.state, sent: dc.bytesSent, received: dc.bytesReceived, dcState: dc.state };
  };
})();
"""

def shell(*args, **kw):
    return subprocess.run(args, check=True, **kw)

def privileged(*args, **kw):
    return shell("sudo", "-n", *args, **kw)

def net(name, *args, **kw):
    return privileged("ip", "netns", "exec", name, *args, **kw)

def link(name, *args):
    return privileged("ip", "-n", name, *args)

def launch(name, *args, env=None, **kw):
    environment = [f"{k}={v}" for k,v in (env or {}).items()]
    return subprocess.Popen(
        ["sudo", "-n", "ip", "netns", "exec", name, "runuser", "-u", USER, "--",
         "env", *environment, *args], **kw)

def certs(directory):
    ca, cakey = directory / "ca.pem", directory / "ca.key"
    leaf, key, csr = (directory / name for name in ("leaf.pem", "leaf.key", "leaf.csr"))
    ext = directory / "leaf.ext"
    ext.write_text(f"subjectAltName=DNS:{DOMAIN}\nextendedKeyUsage=serverAuth\n", encoding="ascii")
    commands = [
        ("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Disposable Studio CI CA",
         "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
         "-keyout", str(cakey), "-out", str(ca)),
        ("req", "-newkey", "rsa:2048", "-nodes", "-subj", f"/CN={DOMAIN}",
         "-keyout", str(key), "-out", str(csr)),
        ("x509", "-req", "-in", str(csr), "-CA", str(ca), "-CAkey", str(cakey), "-CAcreateserial",
         "-days", "2", "-extfile", str(ext), "-out", str(leaf)),
    ]
    for c in commands:
        shell("openssl", *c, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return ca, leaf, key

def read_topology(prefix, directory, roles):
    core = prefix + "r"
    for name in (core, *roles):
        privileged("ip", "netns", "add", name)
        link(name, "link", "set", "lo", "up")
        net(name, "sysctl", "-qw", "net.ipv6.conf.all.disable_ipv6=1", "net.ipv6.conf.default.disable_ipv6=1")
    link(core, "link", "add", "studio", "type", "bridge")
    link(core, "addr", "add", HOST + "/24", "dev", "studio")
    link(core, "link", "set", "studio", "up")
    for index, name in enumerate(roles, start=2):
        inside, outside = prefix + f"c{index}", prefix + f"r{index}"
        privileged("ip", "link", "add", inside, "netns", name, "type", "veth",
                   "peer", "name", outside, "netns", core)
        link(core, "link", "set", outside, "master", "studio")
        net(core, "bridge", "link", "set", "dev", outside, "isolated", "on")
        link(core, "link", "set", outside, "up")
        link(name, "addr", "add", f"192.0.2.{index}/32", "dev", inside)
        link(name, "link", "set", inside, "up")
        link(name, "route", "add", HOST + "/32", "dev", inside)
        hosts = directory / f"{name}-hosts"
        hosts.write_text(f"127.0.0.1 localhost\n{HOST} {DOMAIN}\n", encoding="ascii")
        privileged("mkdir", "-p", "-m", "755", f"/etc/netns/{name}")
        privileged("install", "-m", "644", str(hosts), f"/etc/netns/{name}/hosts")
        net(name, "getent", "hosts", DOMAIN, stdout=subprocess.DEVNULL)
    for index, name in enumerate(roles, start=2):
        other = f"192.0.2.{3 if index == 2 else 2}"
        for forbidden in (other, "198.51.100.10"):
            probe = subprocess.run(["sudo", "-n", "ip", "-n", name, "route", "get", forbidden],
                                   capture_output=True, text=True)
            if probe.returncode == 0 or "Network is unreachable" not in probe.stderr:
                raise RuntimeError(f"Client namespace is not isolated: {forbidden}")
    return core

def create_browser_home(directory, name, ca):
    home = directory / name
    home.mkdir(mode=0o700)
    # Handle both Chrome's current and older NSS DB locations.
    for base in (home / ".local/share/pki/nssdb", home / ".pki/nssdb"):
        base.mkdir(parents=True, mode=0o700)
        db = f"sql:{base}"
        shell("certutil", "-N", "-d", db, "--empty-password", stdout=subprocess.DEVNULL)
        shell("certutil", "-A", "-d", db, "-n", "Disposable Studio CI CA", "-t", "C,,", "-i", str(ca))
    return home


def launch_isolated_chromium(directory, name, home, chromium, jobs):
    # sudo closes Playwright's inherited CDP pipe. Keep Chromium's inspector
    # on its own namespace loopback, and bridge it only to parent loopback
    # using a mode-0600 socket in this disposable directory.
    port = 9222
    sock = directory / (name + ".cdp")
    common = dict(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    browser = launch(name, chromium, "--headless=new", "--no-sandbox", "--no-proxy-server",
                     "--disable-background-networking", "--disable-dev-shm-usage",
                     "--no-first-run", "--disable-breakpad", "--no-default-browser-check",
                     f"--user-data-dir={home / 'profile'}", "--remote-debugging-address=127.0.0.1",
                     f"--remote-debugging-port={port}", "about:blank",
                     env={"HOME": str(home), "XDG_DATA_HOME": str(home / ".local/share"),
                          "XDG_CONFIG_HOME": str(home / ".config")}, **common)
    jobs.append(browser)
    jobs.append(launch(name, "socat", f"UNIX-LISTEN:{sock},fork,mode=0600",
                       f"TCP4:127.0.0.1:{port}", **common))
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        parent_port = probe.getsockname()[1]
    jobs.append(subprocess.Popen(["socat", f"TCP4-LISTEN:{parent_port},bind=127.0.0.1,reuseaddr,fork",
                                  f"UNIX-CONNECT:{sock}"], **common))
    endpoint = f"http://127.0.0.1:{parent_port}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(90):
        if browser.poll() is not None or jobs[-1].poll() is not None:
            break
        try:
            with opener.open(endpoint + "/json/version", timeout=.5) as response:
                descriptor = json.load(response)
            debugger_path = urllib.parse.urlsplit(descriptor.get("webSocketDebuggerUrl", "")).path
            if re.fullmatch(r"/devtools/browser/[0-9a-fA-F-]{36}", debugger_path):
                return f"ws://127.0.0.1:{parent_port}{debugger_path}"
        except (OSError, ValueError):
            pass
        time.sleep(.1)
    raise RuntimeError("Could not attach through the isolated loopback Chromium inspector")


def turn_config(directory, leaf, key, secret, tls):
    template = (ROOT / "deploy/studio/turnserver.conf").read_text()
    replaced = {"cert": leaf, "pkey": key, "userdb": directory / "turndb",
                "pidfile": directory / "turn.pid"}
    rendered = [f"{k}={replaced[k]}" if k in replaced else line
                for line in template.splitlines() for k in [line.partition("=")[0]]]
    rendered += [f"realm={DOMAIN}", f"listening-ip={HOST}", f"relay-ip={HOST}", f"external-ip={HOST}",
                 f"static-auth-secret={secret}", f"allowed-peer-ip={HOST}", "relay-threads=1",
                 "no-udp" if tls else "no-tls", "no-tcp"]
    config = directory / "turn.conf"
    config.write_text("\n".join(rendered) + "\n", encoding="ascii")
    config.chmod(0o600)
    return config

def require_service(namespace, process):
    for _ in range(80):
        result = subprocess.run(["sudo", "-n", "ip", "netns", "exec", namespace, "curl", "--silent", "--fail",
                                 "--max-time", "1", f"http://{HOST}:{PORT}/api/health"], capture_output=True)
        if result.returncode == 0:
            return
        if process.poll() is not None:
            break
        time.sleep(.15)
    raise RuntimeError("MONOLITH signaling not ready on the private hub")

def require_relay(core, turn, protocol):
    if protocol == "udp":
        for _ in range(30):
            result = net(core, "ss", "-H", "-lun", capture_output=True, text=True)
            if f"{HOST}:3478" in result.stdout:
                return
            if turn.poll() is not None:
                break
            time.sleep(.1)
        raise RuntimeError("Private TURN UDP listener did not start")
    for _ in range(30):
        result = subprocess.run(["sudo", "-n", "ip", "netns", "exec", core, "ss", "-H", "-ltn"],
                                capture_output=True, text=True)
        if f"{HOST}:5349" in result.stdout:
            return
        if turn.poll() is not None:
            break
        time.sleep(.1)
    raise RuntimeError("Private TURN TLS listener did not start")

def main(protocol):
    if (os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("GITHUB_REF") != "refs/heads/qa/studio-sessions"
            or os.getuid() == 0 or not sys.platform.startswith("linux")):
        raise RuntimeError("Run only as the non-root user of the dedicated QA workflow.")
    if protocol not in ("udp", "tls"):
        raise RuntimeError("Choose exactly udp or tls")
    for tool in ("sudo", "ip", "ss", "bridge", "sysctl", "turnserver", "socat", "openssl",
                 "certutil", "node", "runuser", "curl"):
        if not shutil.which(tool):
            raise RuntimeError(f"Required local executable missing: {tool}")
    chromium = os.environ.get("MONOLITH_CHROMIUM") or shutil.which("chromium")
    if not chromium or not Path(chromium).is_file():
        raise RuntimeError("Set MONOLITH_CHROMIUM to a local Chromium executable")

    prefix = "mqa" + secrets.token_hex(4)
    sides = [prefix + "a", prefix + "b"]
    core = prefix + "r"
    jobs = []
    with tempfile.TemporaryDirectory(prefix="monolith-private-turn-") as tmp:
        directory = Path(tmp)
        try:
            read_topology(prefix, directory, sides)
            ca, leaf, key = certs(directory)
            homes = [create_browser_home(directory, name, ca) for name in sides]
            secret = secrets.token_hex(32)
            secret_path = directory / "turn-auth"
            secret_path.write_text(secret, encoding="ascii")
            secret_path.chmod(0o600)
            cfg = turn_config(directory, leaf, key, secret, protocol == "tls")
            url = (f"turn:{DOMAIN}:3478?transport=udp" if protocol == "udp"
                   else f"turns:{DOMAIN}:5349?transport=tcp")
            turn = launch(core, "turnserver", "-c", str(cfg), cwd=ROOT,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            jobs.append(turn)
            require_relay(core, turn, protocol)
            if protocol == "tls":
                net(sides[0], "timeout", "5", "openssl", "s_client", "-connect", f"{HOST}:5349",
                    "-servername", DOMAIN, "-verify_hostname", DOMAIN, "-verify_return_error",
                    "-CAfile", str(ca), stdin=subprocess.DEVNULL, capture_output=True)
            signal = launch(core, "/bin/sh", "-ec",
                'export MONOLITH_TURN_SECRET="$(cat "$1")"; exec "$2" --import tsx server.ts',
                "studio-ci", str(secret_path), shutil.which("node"), cwd=ROOT,
                env={"MONOLITH_STUDIO_ENABLED":"1", "HOST":HOST, "PORT":str(PORT),
                     "VITE_MONOLITH_STUDIO_URL":ORIGIN, "NODE_ENV":"development",
                     "MONOLITH_STUN_URLS":"", "MONOLITH_TURN_URLS":url,
                     "TSX_DISABLE_CACHE":"1"},
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            jobs.append(signal)
            require_service(core, signal)
            for side in sides:
                jobs.append(launch(side, "socat", f"TCP4-LISTEN:{PORT},bind=127.0.0.1,fork,reuseaddr",
                                   f"TCP4:{HOST}:{PORT}", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            for side in sides:
                for _ in range(20):
                    result = subprocess.run(["sudo","-n","ip","netns","exec",side,"curl","-fsS","--max-time","1",
                                            f"{ORIGIN}/api/health"], capture_output=True)
                    if result.returncode == 0:
                        break
                    time.sleep(.1)
                else:
                    raise RuntimeError("Loopback-only signaling proxy did not start")

            endpoints = [launch_isolated_chromium(directory, name, home, chromium, jobs)
                         for name, home in zip(sides, homes)]
            with sync_playwright() as pw:
                browsers = []
                try:
                    for endpoint in endpoints:
                        browsers.append(pw.chromium.connect_over_cdp(endpoint, timeout=10_000))
                    pages = [b.new_page() for b in browsers]
                    for p in pages:
                        p.add_init_script(CAPTURE)
                        p.goto(ORIGIN + "/tests/collab/browser-fixture.html?relay")
                        p.wait_for_function("window.studioProbe", timeout=LIMIT)
                    host, guest = pages
                    invite = host.evaluate("studioProbe.create('Relay Host')")
                    guest.evaluate("code => studioProbe.join(code, 'Relay Guest')", invite["roomCode"])
                    for p in pages:
                        p.wait_for_function("""wanted => relayProof().then(s => s?.local === 'relay' &&
                          s.remote === 'relay' && s.relay === wanted && s.state === 'succeeded' && s.dcState === 'open')""",
                          arg=protocol, timeout=LIMIT)
                    before = [p.evaluate("relayProof()") for p in pages]
                    host.evaluate("studioProbe.cursor(.25)")
                    guest.evaluate("studioProbe.cursor(.75)")
                    host.wait_for_function("studioProbe.view().cursors['Relay Guest']?.x === .75",timeout=LIMIT)
                    guest.wait_for_function("studioProbe.view().cursors['Relay Host']?.x === .25",timeout=LIMIT)
                    for index, page in enumerate(pages):
                        page.wait_for_function("""old => relayProof().then(s => s && s.relay === old.relay &&
                          s.local === 'relay' && s.remote === 'relay' && s.sent > old.sent &&
                          s.received > old.received)""", arg=before[index], timeout=LIMIT)
                    print(f"PASS private coturn {protocol}: both selected relay endpoints, actual bidirectional "
                          "presence channel traffic, private peers unable to route directly")
                finally:
                    for browser in browsers:
                        browser.close()
        finally:
            # Only these disposable namespaces; their process lists are unique to this run.
            for name in (*sides, core):
                result = subprocess.run(["sudo","-n","ip","netns","pids",name], capture_output=True, text=True)
                pids = [p for p in result.stdout.split() if p.isdecimal()]
                if pids:
                    subprocess.run(["sudo","-n","kill","-KILL","--",*pids], capture_output=True)
                subprocess.run(["sudo","-n","ip","netns","del",name], capture_output=True)
                hosts = Path("/etc/netns") / name / "hosts"
                subprocess.run(["sudo","-n","rm","-f","--",str(hosts)], capture_output=True)
                subprocess.run(["sudo","-n","rmdir","--",str(hosts.parent)], capture_output=True)
            for job in jobs:
                try:
                    job.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    job.kill()
                    job.wait()

if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) == 2 else "")
