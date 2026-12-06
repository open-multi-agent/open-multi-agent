# Passkeys in one page

A passkey is a key pair your device creates for one website. The site keeps the public key; the private key never leaves your device, and you unlock it with your fingerprint, face, or device PIN. There is no shared secret for an attacker to steal from the server or trick you into typing ([FIDO Alliance](https://fidoalliance.org/passkeys/)).

## How sign-in works

The site sends a random challenge. Your device signs it with the private key after you unlock it, and the site checks the signature with the public key it stored ([W3C WebAuthn](https://www.w3.org/TR/webauthn-3/)).

## What changes for your login service

You store public keys instead of password hashes, and you add a WebAuthn registration and sign-in flow. Keep a recovery path for users who lose every device ([web.dev](https://web.dev/articles/passkey-registration)).
