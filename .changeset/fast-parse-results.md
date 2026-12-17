---
'@electric-sql/pglite': patch
---

Speed up `parseResults` row parsing by hoisting field metadata and constructing row objects/arrays directly, while preserving custom parser and Proxy behavior.
