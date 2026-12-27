<?php
/**
 * MirrorGate read-only API (PHP host, zero database config).
 *
 * Serves the JSON snapshots written by monitor-station/tools/sync-to-mysql.mjs
 * (also stored in MySQL table mirrorgate_snapshots) from ./data so the console,
 * router and Go engine can read baselines / history / catalog without touching
 * Cloudflare D1 or the monitor Worker.
 *
 * Endpoints (also available with a trailing slash or under a subdirectory):
 *   GET /api/baseline      latest per-mirror baseline (with trend + regions)
 *   GET /api/history       ?hours=72&mirror=<id> (filtered from the snapshot)
 *   GET /api/user-stats    crowd aggregate snapshot
 *   GET /api/ingest-stats  anonymous download aggregate snapshot
 *   GET /api/catalog       Ed25519-signed mirror catalog (ETag / 304)
 *   GET /api/health        { ok, source: "php", snapshots: [...] }
 *
 * All responses carry CORS headers and ETag / If-None-Match (304) support.
 */
declare(strict_types=1);

$config = require __DIR__ . '/config.php';
$dataDir = rtrim((string)($config['data_dir'] ?? (__DIR__ . '/data')), '/\\');
$allowOrigin = (string)($config['allow_origin'] ?? '*');
$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));

function cors_header(string $allowOrigin): void {
    header('Access-Control-Allow-Origin: ' . $allowOrigin);
    header('Vary: Origin');
}
function send_json_error(int $status, string $message): void {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode(['ok' => false, 'error' => $message], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}
function load_etags(string $dataDir): array {
    $f = $dataDir . '/etags.json';
    if (!is_file($f)) return [];
    $j = json_decode((string)@file_get_contents($f), true);
    return is_array($j) ? $j : [];
}
function send_json(int $status, array $body): void {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}
function serve_snapshot(string $dataDir, string $name, string $method): void {
    $file = $dataDir . '/' . $name . '.json';
    if (!is_file($file)) send_json_error(503, 'snapshot not available: ' . $name);
    $etags = load_etags($dataDir);
    $etag = isset($etags[$name]) && is_string($etags[$name]) ? $etags[$name] : '"' . sha1_file($file) . '"';
    $inm = trim((string)($_SERVER['HTTP_IF_NONE_MATCH'] ?? ''));
    if ($inm !== '' && ($inm === $etag || $inm === '*' || in_array($etag, array_map('trim', explode(',', $inm)), true))) {
        http_response_code(304);
        header('ETag: ' . $etag);
        header('Cache-Control: public, max-age=60');
        exit;
    }
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: public, max-age=60');
    header('ETag: ' . $etag);
    if ($method === 'HEAD') exit;
    readfile($file);
    exit;
}

if ($method === 'OPTIONS') {
    cors_header($allowOrigin);
    http_response_code(204);
    header('Access-Control-Allow-Methods: GET, HEAD, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type, If-None-Match');
    header('Access-Control-Max-Age: 86400');
    exit;
}
if ($method !== 'GET' && $method !== 'HEAD') send_json_error(405, 'method not allowed');
cors_header($allowOrigin);
header('Access-Control-Expose-Headers: ETag');

$uri = parse_url((string)($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH) ?: '/';
$scriptDir = rtrim(str_replace('\\', '/', dirname((string)($_SERVER['SCRIPT_NAME'] ?? '/'))), '/');
if ($scriptDir !== '' && $scriptDir !== '/' && strpos($uri, $scriptDir) === 0) {
    $uri = substr($uri, strlen($scriptDir));
}
if ($uri === '' || $uri === false) $uri = '/';
$uri = '/' . trim($uri, '/');

switch ($uri) {
    case '/':
    case '/api':
        send_json(200, [
            'ok' => true,
            'service' => 'mirrorgate-php',
            'endpoints' => ['/api/baseline', '/api/history', '/api/user-stats', '/api/ingest-stats', '/api/catalog', '/api/health'],
        ]);
        // no break
    case '/api/health':
    case '/health':
        $snapshots = [];
        foreach (glob($dataDir . '/*.json') ?: [] as $f) {
            $snapshots[] = basename($f, '.json');
        }
        sort($snapshots);
        send_json(200, [
            'ok' => true,
            'service' => 'mirrorgate-php',
            'source' => 'php',
            'php' => PHP_VERSION,
            'snapshots' => $snapshots,
            'time' => (int)round(microtime(true) * 1000),
        ]);
        // no break
    case '/api/baseline':
        serve_snapshot($dataDir, 'baseline', $method);
        // no break
    case '/api/user-stats':
        serve_snapshot($dataDir, 'user-stats', $method);
        // no break
    case '/api/ingest-stats':
        serve_snapshot($dataDir, 'ingest-stats', $method);
        // no break
    case '/api/catalog':
        serve_snapshot($dataDir, 'catalog', $method);
        // no break
    case '/api/history':
        $file = $dataDir . '/history-72h.json';
        if (!is_file($file)) send_json_error(503, 'snapshot not available: history');
        $data = json_decode((string)file_get_contents($file), true);
        if (!is_array($data)) send_json_error(503, 'history snapshot is corrupt');
        $mirror = isset($_GET['mirror']) ? trim((string)$_GET['mirror']) : '';
        $hours = isset($_GET['hours']) ? max(1, min(720, (int)$_GET['hours'])) : 0;
        $series = $data['series'] ?? [];
        if ($mirror !== '' && is_array($series)) {
            $series = isset($series[$mirror]) ? [$mirror => $series[$mirror]] : [];
        }
        if ($hours > 0 && is_array($series)) {
            $cutoff = (int)round(microtime(true) * 1000) - $hours * 3600 * 1000;
            foreach ($series as $mid => $rows) {
                if (!is_array($rows)) continue;
                $series[$mid] = array_values(array_filter($rows, function ($r) use ($cutoff) {
                    return is_array($r) && isset($r['hour']) && (int)$r['hour'] >= $cutoff;
                }));
            }
        }
        send_json(200, [
            'ok' => true,
            'source' => 'php',
            'mirror' => $mirror !== '' ? $mirror : null,
            'hours' => $hours > 0 ? $hours : (int)($data['hours'] ?? 72),
            'series' => $series,
        ]);
        // no break
    default:
        send_json_error(404, 'not found');
}
