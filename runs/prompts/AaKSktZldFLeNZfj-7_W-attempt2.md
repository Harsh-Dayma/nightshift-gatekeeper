Fix SonarQube rule typescript:S3923 at src/services/orders.ts:102.

Issue message: Remove this conditional structure or edit its code blocks so that they're not all the same.

Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run npm test before finishing.

Previous attempt failed with: Tirion failed (exit 1): error: no provider is configured
  cause: choose primary credentials in this Provider profile's Authentication settings
  next: store a key with `tirion auth set <provider>`, or select the variable that holds it in the profile's authentication.primary
