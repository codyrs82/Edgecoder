// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

// Imported first by every process entry point: hybrid post-quantum TLS key exchange (pq-tls.ts)
// before the process opens or accepts any TLS connection.
import { applyPqTlsDefaults } from "./pq-tls.js";

applyPqTlsDefaults();
