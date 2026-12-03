# 004 Exact dependency-cache keys

Cache only declared dependency directories. Include repository, schema, execution platform, image, ordered commands and declared Git input bytes in the key. Restore by exact key and verify SHA-256 before use. Publish only successful, fenced attempts. A miss runs the same commands. Repositories must declare every dependency input and their commands must still verify the restored data. General build output caching is deferred.
