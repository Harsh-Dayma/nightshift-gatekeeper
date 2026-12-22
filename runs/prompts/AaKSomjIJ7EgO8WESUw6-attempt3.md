Fix SonarQube rule typescript:S1862 at src/services/legacy.ts:28.

Issue message: This condition is covered by the one on line 26

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): error: no provider is configured
  cause: choose primary credentials in this Provider profile's Authentication settings
  next: store a key with `tirion auth set <provider>`, or select the variable that holds it in the profile's authentication.primary
