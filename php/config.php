<?php
// MirrorGate PHP read-offload API configuration. Edit as needed.
return [
    // Directory holding the JSON snapshots (written by tools/sync-to-mysql.mjs).
    'data_dir' => __DIR__ . '/data',
    // CORS origin: '*' for public read-only, or your console origin.
    'allow_origin' => '*',
];
