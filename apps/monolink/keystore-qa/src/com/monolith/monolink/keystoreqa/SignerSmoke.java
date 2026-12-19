package com.monolith.monolink.keystoreqa;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;
import android.os.Process;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.UUID;

/** No exported service/Activity, app permissions, transport, or real device credentials. */
public final class SignerSmoke extends Instrumentation {
    private static final String PROVIDER = "AndroidKeyStore";
    private static final String PROCESS_INSTANCE = UUID.randomUUID().toString();
    private Bundle args;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        args = arguments;
        start();
    }

    @Override public void onStart() {
        super.onStart();
        Bundle result = new Bundle();
        try {
            String phase = args != null ? args.getString("phase") : null;
            String alias = args != null ? args.getString("alias") : null;
            require(alias != null && alias.matches("monolink_qa_[0-9a-f]{32}"), "invalid_test_alias");
            require("create".equals(phase) || "restart".equals(phase) || "cleanup".equals(phase) ||
                    "absent".equals(phase), "invalid_test_phase");
            result.putString("phase", phase);
            result.putString("processInstance", PROCESS_INSTANCE);
            result.putInt("pid", Process.myPid());

            KeyStore store = openStore();
            if ("cleanup".equals(phase) || "absent".equals(phase)) {
                if ("cleanup".equals(phase)) store.deleteEntry(alias);
                KeyStore fresh = openStore();
                require(!fresh.containsAlias(alias) && fresh.getKey(alias, null) == null &&
                        fresh.getCertificate(alias) == null, "alias_not_removed");
                result.putString("aliasState", "absent");
            } else {
                if ("create".equals(phase)) {
                    require(!store.containsAlias(alias), "alias_already_exists");
                    KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER);
                    generator.initialize(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                            .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                            .setDigests(KeyProperties.DIGEST_SHA256)
                            .setUserAuthenticationRequired(false) // synthetic QA only; not a pairing consent policy
                            .build());
                    generator.generateKeyPair();
                    store = openStore();
                }
                require(store.containsAlias(alias), "alias_missing");
                Key key = store.getKey(alias, null);
                Certificate cert = store.getCertificate(alias);
                require(key instanceof PrivateKey && cert != null, "invalid_keystore_entry");
                PrivateKey privateKey = (PrivateKey) key;
                require(privateKey.getEncoded() == null && privateKey.getFormat() == null, "private_encoding_available");

                PublicKey publicKey = cert.getPublicKey();
                require(publicKey instanceof ECPublicKey && ((ECPublicKey) publicKey).getParams()
                        .getCurve().getField().getFieldSize() == 256, "unexpected_public_algorithm");
                byte[] spki = publicKey.getEncoded();
                require(spki != null && "X.509".equals(publicKey.getFormat()), "missing_public_spki");
                KeyFactory factory = KeyFactory.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER);
                KeyInfo info = factory.getKeySpec(privateKey, KeyInfo.class);
                require(info.getKeySize() == 256 && info.getOrigin() == KeyProperties.ORIGIN_GENERATED &&
                        info.getPurposes() == KeyProperties.PURPOSE_SIGN &&
                        Arrays.equals(info.getDigests(), new String[] {KeyProperties.DIGEST_SHA256}),
                        "unexpected_key_authorizations");
                // A fresh deterministic test message per phase. Signatures never leave this process.
                byte[] data = ("MonoLink-disposable-Keystore-fixture:" + phase).getBytes(StandardCharsets.UTF_8);
                Signature signer = Signature.getInstance("SHA256withECDSA");
                signer.initSign(privateKey);
                require(signer.getProvider().getName().startsWith(PROVIDER), "unexpected_signer_provider");
                signer.update(data);
                byte[] signature = signer.sign();
                require(verify(publicKey, data, signature), "valid_signature_rejected");
                byte[] changed = data.clone();
                changed[changed.length - 1] ^= 1;
                require(!verify(publicKey, changed, signature), "modified_fixture_accepted");

                result.putString("fingerprint", hex(MessageDigest.getInstance("SHA-256").digest(spki)));
                result.putString("privateEncoding", "unavailable");
                result.putString("signerProvider", signer.getProvider().getName());
                result.putString("securityLevel", reportedLevel(info.getSecurityLevel()));
            }
            result.putString("result", "pass");
            finish(Activity.RESULT_OK, result);
        } catch (Exception failure) {
            result.putString("result", "fail");
            // Stable invariant IDs contain no inputs. Provider exceptions may include internals;
            // share type only for those, not raw exceptions, key material, or fixture signatures.
            String why = failure instanceof Failure ? failure.getMessage() : failure.getClass().getSimpleName();
            result.putString("why", why);
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private static KeyStore openStore() throws Exception {
        KeyStore store = KeyStore.getInstance(PROVIDER);
        store.load(null);
        return store;
    }

    private static boolean verify(PublicKey key, byte[] data, byte[] signature) throws Exception {
        Signature verifier = Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(key);
        verifier.update(data);
        return verifier.verify(signature);
    }

    private static String hex(byte[] bytes) {
        StringBuilder output = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            output.append(Character.forDigit((b >>> 4) & 15, 16));
            output.append(Character.forDigit(b & 15, 16));
        }
        return output.toString();
    }

    private static String reportedLevel(int level) {
        switch (level) {
            case KeyProperties.SECURITY_LEVEL_SOFTWARE: return "software";
            case KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT: return "trusted-environment";
            case KeyProperties.SECURITY_LEVEL_STRONGBOX: return "strongbox";
            case KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE: return "unknown-secure";
            default: return "unknown";
        }
    }

    private static void require(boolean ok, String invariant) throws Failure {
        if (!ok) throw new Failure(invariant);
    }

    private static final class Failure extends Exception {
        private static final long serialVersionUID = 1L;
        Failure(String name) { super(name); }
    }
}
