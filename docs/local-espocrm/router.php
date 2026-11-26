<?php
// Minimal router so PHP's built-in server can serve EspoCRM (mimics the Apache/nginx config).
$root = getenv('ESPO_ROOT');
$uri = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (str_starts_with($uri, '/client/')) {
    $file = $root . $uri;
    if (is_file($file)) {
        $ext = pathinfo($file, PATHINFO_EXTENSION);
        $types = ['js'=>'application/javascript','css'=>'text/css','json'=>'application/json','svg'=>'image/svg+xml','png'=>'image/png','woff2'=>'font/woff2','woff'=>'font/woff','ttf'=>'font/ttf','tpl'=>'text/html','html'=>'text/html','ico'=>'image/x-icon','gif'=>'image/gif','jpg'=>'image/jpeg'];
        header('Content-Type: ' . ($types[$ext] ?? 'application/octet-stream'));
        readfile($file);
        return true;
    }
    http_response_code(404); return true;
}
if (str_starts_with($uri, '/api/v1/')) {
    $_SERVER['SCRIPT_NAME'] = '/api/v1/index.php';
    chdir($root . '/public/api/v1');
    require $root . '/public/api/v1/index.php';
    return true;
}
$pub = $root . '/public' . $uri;
if ($uri !== '/' && is_file($pub) && !str_ends_with($pub, '.php')) return false;
$_SERVER['SCRIPT_NAME'] = '/index.php';
chdir($root . '/public');
require $root . '/public/index.php';
return true;
