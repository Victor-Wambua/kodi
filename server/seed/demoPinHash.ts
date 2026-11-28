/**
 * PBKDF2-SHA256 hash (210,000 iterations, random salt) of the demo PIN, which is public: the sign-in page
 * prints it. It is precomputed so that opening the demo does not spend a few hundred milliseconds of
 * CPU deriving it on a phone. tests/seed.test.ts checks that it still matches `DEMO_PIN`.
 */
export const DEMO_PIN_HASH =
  'pbkdf2-sha256$210000$0fac985f5de35d16204b5e9f146961c2$5d56fcd332f3084ab4b09f32fc771dc88086dc62224bccd3ef311242cf4f8dc2';
