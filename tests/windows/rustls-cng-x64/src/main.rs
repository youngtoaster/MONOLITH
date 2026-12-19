#[cfg(all(windows, target_arch = "x86_64"))]
mod win {
    use rustls::{pki_types::CertificateDer, sign::SigningKey, SignatureScheme};
    use rustls_cng::{key::NCryptKey, signer::CngSigningKey};
    use std::{ffi::OsString, io, path::PathBuf};
    use windows_sys::Win32::Security::Cryptography::{
        NCryptFreeObject, NCryptOpenKey, NCryptOpenStorageProvider, NCRYPT_SILENT_FLAG,
        NCRYPT_KEY_HANDLE, NCRYPT_PROV_HANDLE, MS_KEY_STORAGE_PROVIDER,
    };
    use webpki::{EndEntityCert, ring::ECDSA_P256_SHA256};

    struct Provider(NCRYPT_PROV_HANDLE);
    impl Drop for Provider {
        fn drop(&mut self) {
            // SAFETY: only initialized after a successful NCryptOpenStorageProvider.
            unsafe { NCryptFreeObject(self.0) };
        }
    }
    fn status(name: &str, result: i32) -> io::Result<()> {
        if result != 0 { Err(io::Error::other(format!("{name} failed ({result:#x})"))) }
        else { Ok(()) }
    }
    fn failed(msg: &str) -> io::Error { io::Error::other(msg) }
    fn arg(x: Option<OsString>) -> Result<OsString, io::Error> {
        x.ok_or_else(|| failed("Expected a test alias and public-evidence directory"))
    }

    pub fn test() -> Result<(), Box<dyn std::error::Error>> {
        let mut args=std::env::args_os().skip(1);
        let alias = arg(args.next())?.into_string().map_err(|_| failed("Invalid UTF-8 in disposable CNG test alias"))?;
        let root=PathBuf::from(arg(args.next())?);
        if args.next().is_some() { return Err(failed("Unexpected arguments").into()); }
        let suffix=alias.strip_prefix("MonoLinkQa-Cng-").ok_or_else(||failed("Refusing a non-QA alias"))?;
        if suffix.len()!=32 || !suffix.bytes().all(|b|b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(failed("Refusing a non-QA alias").into());
        }
        let evidence = std::fs::read(root.join("public.spki"))?;
        let cert = CertificateDer::from(std::fs::read(root.join("public-cert.der"))?);
        let parsed = EndEntityCert::try_from(&cert).map_err(|e| failed(&format!("{e:?}")))?;
        let mut provider: NCRYPT_PROV_HANDLE=0;
        // SAFETY: writes to a live out-parameter; built-in provider name is NUL terminated.
        status("NCryptOpenStorageProvider",unsafe { NCryptOpenStorageProvider(&mut provider,MS_KEY_STORAGE_PROVIDER,0) })?;
        let provider=Provider(provider);
        let wide: Vec<u16> = alias.encode_utf16().chain([0]).collect();
        let mut handle: NCRYPT_KEY_HANDLE=0;
        // SAFETY: provider owns a live handle, wide is NUL terminated, output is writable.
        // User scope only; no NCRYPT_MACHINE_KEY_FLAG. No confirmation UI or export.
        status("NCryptOpenKey",unsafe { NCryptOpenKey(provider.0,&mut handle,wide.as_ptr(),0,NCRYPT_SILENT_FLAG) })?;
        let key=CngSigningKey::new(NCryptKey::new_owned(handle))?;
        let actual=key.public_key().ok_or_else(||failed("CNG signer did not expose its public SPKI"))?;
        if actual.as_ref()!=evidence { return Err(failed("CNG signer public identity changed").into()); }
        if key.choose_scheme(&[SignatureScheme::ED25519]).is_some() {
            return Err(failed("P-256 signer offered an unrelated signature scheme").into());
        }
        let signer=key.choose_scheme(&[SignatureScheme::ECDSA_NISTP256_SHA256])
            .ok_or_else(||failed("CNG failed to provide a P-256 rustls Signer"))?;
        let challenge=std::fs::read(root.join("challenge.bin"))?;
        if challenge.len()!=32 { return Err(failed("Unexpected QA challenge length").into()); }
        let message=[b"MonoLink Windows rustls CNG QA".as_slice(),&challenge].concat();
        let signature=signer.sign(&message)?;
        parsed.verify_signature(ECDSA_P256_SHA256,&message,&signature).map_err(|e| failed(&format!("{e:?}")))?;
        let mut changed=message;
        changed[0]^=1;
        if parsed.verify_signature(ECDSA_P256_SHA256,&changed,&signature).is_ok() {
            return Err(failed("Altered message unexpectedly verified").into());
        }
        println!("Rustls CNG P-256 signer matched persisted SPKI and produced a certificate-verifiable DER signature.");
        Ok(())
    }
}

#[cfg(all(windows,target_arch="x86_64"))]
fn main() -> Result<(),Box<dyn std::error::Error>> { win::test() }

#[cfg(not(all(windows,target_arch="x86_64")))]
fn main() { panic!("Native Windows x64 CI is required for the CNG signer QA."); }
