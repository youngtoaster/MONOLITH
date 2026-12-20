import hashlib, io, json, os, pathlib, struct, subprocess, zipfile

repo = 'youngtoaster/MONOLITH'
run_id = 50648470571
job_id = 156284351678
commit = 'ddab17d5e9c1e24a552f616b67eabaf4fc447acb'
artifact_id = 17374893987
artifact_digest = '51b3caa856c2537e79552aa2c468b41d914be01957d1444c039b983a98ba2536'
name = 'MONOLINK-Windows-Nearby-GUI-QA.zip'
exe_name = 'MONOLINK-Nearby-GUI-QA.exe'
readme = 'START HERE.txt'
receipt_name = 'windows-release-receipt.json'
def must(value, why):
    if not value: raise RuntimeError(why)
def sha(data): return hashlib.sha256(data).hexdigest()
def api(path): return subprocess.check_output(['gh', 'api', f'repos/{repo}/actions/{path}'])
must(os.environ['GITHUB_REPOSITORY'] == repo and os.environ['GITHUB_REF'] == 'refs/heads/qa/monolink-windows-gui-release-repack', 'Wrong staging identity')
run = json.loads(api(f'runs/{run_id}'))
must(run['head_sha'] == commit and run['run_attempt'] == 1 and run['status'] == 'completed' and run['conclusion'] == 'success', 'Original Windows workflow did not pass')
job = json.loads(api(f'jobs/{job_id}'))
must(job['run_id'] == run_id and job['conclusion'] == 'success' and all(any(x['name'] == name and x['conclusion'] == 'success' for x in job['steps']) for name in [
    'Build isolated GUI and exercise Windows launch without advertising',
    'Stage exactly the launch-verified Windows candidate and receipt'
]), 'Original launch job did not pass')
art = json.loads(api(f'artifacts/{artifact_id}'))
must(art['id'] == artifact_id and art['workflow_run']['id'] == run_id and art['workflow_run']['head_sha'] == commit and not art['expired'] and art['name'] == f'monolink-windows-gui-release-candidate-{run_id}-1' and art['digest'] == 'sha256:' + artifact_digest, 'Artifact record mismatch')
outer = api(f'artifacts/{artifact_id}/zip')
must(len(outer) == art['size_in_bytes'] and sha(outer) == artifact_digest, 'Artifact download mismatch')
with zipfile.ZipFile(io.BytesIO(outer)) as z:
    must(sorted(z.namelist()) == sorted([name, receipt_name]), 'Unexpected original outer asset set')
    original = z.read(name)
    receipt = json.loads(z.read(receipt_name))
must(receipt['run_id'] == str(run_id) and receipt['package_commit'] == commit and receipt['source_commit'] == '78716589d3f0d03154dd837ec0ebc06e5176def8' and receipt['source_tree'] == '71152176ec9fd68336f27b76fc76c22744b64ed6', 'Original receipt identity mismatch')
must(receipt['gui_launch_verified'] is True and receipt['pairing_supported'] is False and receipt['project_access_supported'] is False and receipt['discovery_started'] is False and receipt['authenticode_status'] == 'NotSigned' and receipt['architecture'] == 'x64' and receipt['pe_subsystem'] == 'WINDOWS_GUI', 'Original receipt gates mismatch')
must(receipt['asset_bytes'] == len(original) and receipt['zip_sha256'] == sha(original) and receipt['asset_name'] == name, 'Original ZIP mismatch')
with zipfile.ZipFile(io.BytesIO(original)) as z:
    must(sorted(z.namelist()) == sorted([exe_name,readme]), 'Unexpected original ZIP contents')
    executable = z.read(exe_name)
must(receipt['exe_bytes'] == len(executable) and receipt['exe_sha256'] == sha(executable), 'Original launch-tested EXE mismatch')
pe, = struct.unpack_from('<I', executable, 0x3c)
must(executable[:2] == b'MZ' and executable[pe:pe+4] == b'PE\0\0' and struct.unpack_from('<H',executable,pe+4)[0] == 0x8664 and struct.unpack_from('<H',executable,pe+24+68)[0] == 2, 'Original PE is not a no-console x64 Windows GUI')
out = pathlib.Path(os.environ['RUNNER_TEMP']) / 'monolink-windows-gui-release-repack'
out.mkdir()
instructions = """MONOLINK Nearby QA (Windows x64)

This separate discovery-only preview does not update the DAW.
Extract the ZIP and open MONOLINK-Nearby-GUI-QA.exe normally. No terminal or installation.
Use trusted local Wi-Fi on both devices. In Windows, click Start discovery test.
Leave its window active, then tap Connect in MONOLINK Connect QA on Android.
Check whether a generic MONOLITH Studio label appears. Windows confirmation alone does not mean your phone saw it.
Tap Stop discovery in Windows and check whether the row disappears. Discovery also ends if you leave the Windows window or after 25 seconds.
Pairing, remote control and project access are not available in this preview.
The Windows executable is unsigned. If Windows blocks it, stop; do not bypass warnings, disable protection, grant firewall exceptions or change your network profile or router.
"""
with zipfile.ZipFile(out / name,'x',compression=zipfile.ZIP_DEFLATED) as z:
    z.writestr(exe_name,executable)
    z.writestr(readme,instructions.encode('utf-8'))
with zipfile.ZipFile(out / name) as z:
    must(sorted(z.namelist()) == sorted([exe_name,readme]), 'Unexpected repack contents')
    must(sha(z.read(exe_name)) == receipt['exe_sha256'] and len(z.read(exe_name)) == receipt['exe_bytes'], 'Repack modified the verified executable')
updated = (out / name).read_bytes()
receipt.update(launch_package_commit=receipt['package_commit'], launch_run_id=receipt['run_id'], launch_artifact_id=artifact_id, launch_artifact_sha256=artifact_digest, launch_zip_sha256=receipt['zip_sha256'], package_commit=os.environ['GITHUB_SHA'], run_id=os.environ['GITHUB_RUN_ID'], asset_bytes=len(updated), zip_sha256=sha(updated))
(out / receipt_name).write_text(json.dumps(receipt,sort_keys=True,indent=2)+'\n',encoding='utf-8')
print(json.dumps(receipt,sort_keys=True))
