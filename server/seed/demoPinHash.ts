/**
 * PBKDF2-SHA256 hash (600,000 iterations, random salt) of the demo PIN, which is public: the sign-in page
 * prints it. It is precomputed so that opening the demo does not spend a few hundred milliseconds of
 * CPU deriving it on a phone. tests/seed.test.ts checks that it still matches `DEMO_PIN`.
 */
export const DEMO_PIN_HASH =
  'pbkdf2-sha256$600000$a797e83d667e8358e49019263493b985$314a36a354749460a79008737e1a513ff3a633137945112e31f5ca79d6c2d8fa';
