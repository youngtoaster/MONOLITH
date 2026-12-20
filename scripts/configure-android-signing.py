"""Owner-run setup. No signing material goes in the checkout or command arguments."""
import argparse
import base64
import getpass
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys

REPO = "github.com/youngtoaster/MONOLITH"
PREFIX = "MONOLITH_ANDROID_"
PIN = PREFIX + "SIGNER_SHA256"


def gh(*args, value=None):
    return subprocess.run(["gh", *args, "--repo", REPO], input=value,
                          stdout=subprocess.PIPE, check=True).stdout.decode().strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("keystore", type=Path, help="Private keystore path outside your repository")
    parser.add_argument("--alias", default="monolith")
    parser.add_argument("--create", action="store_true", help="First signing identity only")
    parser.add_argument("--check-only", action="store_true", help="Offline, never upload")
    args = parser.parse_args()
    path = args.keystore.expanduser().resolve()
    if Path(__file__).resolve().parents[1] in path.parents:
        parser.error("Store the keystore outside the checkout.")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,80}", args.alias):
        parser.error("Use a simple signing alias.")
    if args.create and path.exists():
        parser.error("Refusing to replace an existing keystore.")
    if not args.create and not path.is_file():
        parser.error("Supply the original keystore path.")
    pin = ""
    if not args.check_only:
        pin = gh("variable", "list", "--json", "name,value", "--jq",
                 '.[] | select(.name=="' + PIN + '") | .value')
        names = gh("secret", "list", "--json", "name", "--jq", ".[].name").splitlines()
        if args.create and (pin or any(n.startswith(PREFIX) for n in names)):
            parser.error("Signing settings already exist. Recover the original key before proceeding.")
    password = getpass.getpass("Keystore password: ")
    if not password or any(c in password for c in "\r\n"):
        parser.error("Enter a nonempty single-line password.")
    common = ["-keystore", str(path), "-alias", args.alias, "-storepass:env", "STORE_PASS"]
    env = dict(os.environ, STORE_PASS=password)
    if args.create:
        if len(password) < 16 or password != getpass.getpass("Confirm new password: "):
            parser.error("Use a matching password of at least 16 characters.")
        os.umask(0o077)
        path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["keytool", "-genkeypair", *common, "-keypass:env", "STORE_PASS",
                        "-storetype", "PKCS12", "-keyalg", "RSA", "-keysize", "4096",
                        "-validity", "15000", "-dname", "CN=MONOLITH Android Release"], env=env, check=True)
        key_password = password
        print("Back up the keystore and password securely before publishing.")
    else:
        key_password = getpass.getpass("Key password (Enter if same): ") or password
    subprocess.run(["keytool", "-certreq", *common, "-keypass:env", "KEY_PASS"],
                   env=dict(env, KEY_PASS=key_password), check=True, stdout=subprocess.DEVNULL)
    cert = subprocess.check_output(["keytool", "-exportcert", *common], env=env)
    fingerprint = hashlib.sha256(cert).hexdigest()
    print("Signer SHA-256", fingerprint)
    if pin and pin != fingerprint:
        parser.error("Signer differs from the configured pin. Recover the original key.")
    if args.check_only:
        return
    if input("Set the four signing secrets and signer pin on " + REPO + "? Type UPLOAD: ") != "UPLOAD":
        return
    for name, value in [("KEYSTORE_BASE64", base64.b64encode(path.read_bytes())),
                        ("KEYSTORE_PASSWORD", password.encode()), ("KEY_ALIAS", args.alias.encode()),
                        ("KEY_PASSWORD", key_password.encode())]:
        gh("secret", "set", PREFIX + name, value=value)
    gh("variable", "set", PIN, "--body", fingerprint)
    if input("Run the paired release from main now? Type RELEASE: ") == "RELEASE":
        gh("workflow", "run", "windows-release.yml", "--ref", "main", "-f", "publish_paired=true")
        print("Requested Windows and Android release. Check GitHub Actions for results.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
