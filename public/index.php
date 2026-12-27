<?php

declare(strict_types=1);

use App\Controllers\AiController;
use App\Controllers\ApiTokenController;
use App\Controllers\McpController;
use App\Controllers\AiReceiptController;
use App\Controllers\AiUsageController;
use App\Controllers\AppReleaseController;
use App\Controllers\CapitalController;
use App\Controllers\PromoController;
use App\Controllers\ClosingController;
use App\Controllers\DrawerController;
use App\Controllers\WageController;
use App\Controllers\AttachmentController;
use App\Controllers\AuditController;
use App\Controllers\AuthController;
use App\Controllers\BackupController;
use App\Controllers\ConsignorController;
use App\Controllers\ConsignorHoldController;
use App\Controllers\DashboardController;
use App\Controllers\DeviceAdminController;
use App\Controllers\DeviceController;
use App\Controllers\InventoryController;
use App\Controllers\SupplierController;
use App\Controllers\MobileController;
use App\Controllers\MemberController;
use App\Controllers\MigrationsController;
use App\Controllers\SecurityController;
use App\Controllers\SelfUpdateController;
use App\Controllers\MyConsignorController;
use App\Controllers\OaAdminController;
use App\Controllers\PerfController;
use App\Controllers\PortalController;
use App\Controllers\PosImportController;
use App\Controllers\ProductSplitController;
use App\Controllers\DamageController;
use App\Controllers\StockAdjustmentController;
use App\Controllers\PurchaseController;
use App\Controllers\PurchaseVoucherController;
use App\Controllers\ReceiveController;
use App\Controllers\ReportsController;
use App\Controllers\ReturnController;
use App\Controllers\SaleEditController;
use App\Controllers\ScanLinkController;
use App\Controllers\SalesController;
use App\Controllers\SettingsController;
use App\Controllers\SsoController;
use App\Controllers\StockCountController;
use App\Controllers\SaleGroupController;
use App\Controllers\MonthlyClosingController;
use App\Controllers\UsersController;
use App\Controllers\WithdrawController;
use App\Middleware\AuthMiddleware;
use App\Middleware\DeviceAuthMiddleware;
use App\Middleware\MobileAuthMiddleware;
use App\Middleware\ReadOnlyGuard;
use App\Middleware\CsrfMiddleware;
use App\Middleware\RoleGuard;
use App\Services\DiskUsageService;
use App\Services\SettingsService;
use App\Support\AppShell;
use App\Support\Config;
use App\Support\Db;
use App\Support\RequestLog;
use App\Support\SessionLifetime;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\Factory\AppFactory;

require dirname(__DIR__) . '/vendor/autoload.php';

$requestStarted = microtime(true);
// The Android POS app signs every request with its device token and keeps no cookies:
// starting a session for it would only leave an empty session file per request.
$deviceApi = preg_match('#/api/(device|mobile)/#', (string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH)) === 1
    // The mobile app's native screens call the web's own endpoints with the device token (AuthMiddleware).
    || trim((string) ($_SERVER['HTTP_X_DEVICE_TOKEN'] ?? '')) !== ''
    // Claude Desktop (MCP) and other programs signed in by a connection token (ApiTokenAuth): no cookie either.
    || preg_match('#/api/mcp(/|$)#', (string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH)) === 1
    || str_starts_with(trim((string) ($_SERVER['HTTP_X_API_TOKEN'] ?? '')), 'rvc_')
    || preg_match('/^Bearer\s+rvc_/i', (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '')) === 1;
if (!$deviceApi && session_status() === PHP_SESSION_NONE) {
    // PHP locks the session file while a request holds it open, so one slow request
    // (an AI receipt read, a POS import) would make every other request of that user
    // wait. Only sign-in/out, role switching and impersonation change the session;
    // every other request reads it and releases the lock at once.
    $writesSession = preg_match('#/auth/|/impersonate$#', (string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH)) === 1;
    // Idle lifetime set by the admin (Settings > ผู้ใช้งาน); see SessionLifetime.
    $sessionTtl = SessionLifetime::hours() * 3600;
    session_start([
        'cookie_httponly' => true,
        'cookie_samesite' => 'Lax',
        'cookie_lifetime' => $sessionTtl,
        'gc_maxlifetime' => $sessionTtl,
        'save_path' => SessionLifetime::savePath(),
        'read_and_close' => !$writesSession,
    ]);
    SessionLifetime::keepAlive($sessionTtl);
}
$sessionWait = microtime(true) - $requestStarted;

if (!Config::isInstalled()) {
    header('Content-Type: application/json; charset=utf-8');
    http_response_code(503);
    echo json_encode(['error' => 'ยังไม่ได้ติดตั้งระบบ กรุณาเปิด /install.php ก่อนใช้งาน']);
    exit;
}

date_default_timezone_set(Config::get('app.timezone', 'Asia/Bangkok'));

$app = AppFactory::create();
$app->addBodyParsingMiddleware();

$basePath = rtrim(dirname($_SERVER['SCRIPT_NAME']), '/');
// /auth/* (RVC-ONE sign-in) also arrives here rewritten from the project root
// by /.htaccess, because the registered redirect_uri has no /public in it.
$requestPath = (string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if (str_ends_with($basePath, '/public') && !str_starts_with($requestPath . '/', $basePath . '/')) {
    $basePath = substr($basePath, 0, -strlen('/public'));
}
if ($basePath !== '' && $basePath !== '/') {
    $app->setBasePath($basePath);
}

$app->addErrorMiddleware(false, true, true)
    ->setDefaultErrorHandler(function (Request $request, \Throwable $exception) use ($app) {
        $response = $app->getResponseFactory()->createResponse();
        $status = $exception instanceof \Slim\Exception\HttpException ? $exception->getCode() : 500;
        $response->getBody()->write(json_encode(['error' => $exception->getMessage()], JSON_UNESCAPED_UNICODE));
        return $response->withHeader('Content-Type', 'application/json')->withStatus($status ?: 500);
    });

// ---- Public routes ----
$app->post('/api/auth/login', [AuthController::class, 'login']);
$app->get('/api/auth/methods', [AuthController::class, 'methods']);
$app->post('/api/auth/qr', [AuthController::class, 'qrStart']);
$app->get('/api/auth/qr/status', [AuthController::class, 'qrStatus']);
$app->get('/api/portal/{code}/{token}', [PortalController::class, 'show']);

// ---- Claude Desktop / MCP clients (McpController): signed in by a connection token made on the page เชื่อมต่อ Claude ----
McpController::$app = $app;
$app->post('/api/mcp', [McpController::class, 'handle']);
$app->post('/api/mcp/{token:rvc_[a-f0-9]{48}}', [McpController::class, 'handle']);
$app->map(['GET', 'DELETE'], '/api/mcp[/{token}]', [McpController::class, 'noStream']);

// ---- Android POS app (docs/android-pos-app.md): the app file is open to download (useless until paired) ----
$app->get('/api/app/pos.apk', [AppReleaseController::class, 'download']);
$app->get('/api/app/pos.json', [AppReleaseController::class, 'info']);
// The mobile app (see below) is downloaded the same way.
$app->get('/api/app/mobile.apk', [AppReleaseController::class, 'download'])->add(fn ($r, $h) => $h->handle($r->withAttribute('kind', 'mobile')));
$app->get('/api/app/mobile.json', [AppReleaseController::class, 'info'])->add(fn ($r, $h) => $h->handle($r->withAttribute('kind', 'mobile')));
// Pairing is open, the rest needs the device token.
$app->post('/api/device/v1/pair/start', [DeviceController::class, 'pairStart']);
$app->post('/api/device/v1/pair/status', [DeviceController::class, 'pairStatus']);
$app->group('/api/device/v1', function ($group) {
    $group->get('/ping', [DeviceController::class, 'ping']);
    $group->get('/me', [DeviceController::class, 'me']);
    $group->put('/settings', [DeviceController::class, 'settings']);
    $group->get('/catalog', [DeviceController::class, 'catalog'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/catalog/popular', [DeviceController::class, 'popular'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/promos', [DeviceController::class, 'promos'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/background', [SettingsController::class, 'posBackgroundImage']);
    $group->get('/products/{id:[0-9]+}/photo', [StockCountController::class, 'photo']);
    $group->post('/sales', [DeviceController::class, 'syncSales'])
        ->add(new RoleGuard('sales.create'));
    // Store members and points (migration 0088): the same as on the web POS. Naming the buyer and
    // spending points need the server; a sale made offline still carries the buyer and the points held.
    $group->get('/sales/members', [MemberController::class, 'posSearch'])->add(new RoleGuard('sales.create'));
    $group->get('/sales/members/{oa:[0-9]+}', [MemberController::class, 'posPick'])->add(new RoleGuard('sales.create'));
    $group->get('/sales/member-card/{id:[0-9]+}', [MemberController::class, 'posCard'])->add(new RoleGuard('sales.create'));
    $group->post('/sales/points/hold', [MemberController::class, 'hold'])->add(new RoleGuard('sales.create'));
    $group->post('/sales/points/release', [MemberController::class, 'release'])->add(new RoleGuard('sales.create'));
    $group->get('/redeems', [MemberController::class, 'posRedeems'])->add(new RoleGuard('sales.create'));
    $group->post('/sales/surveys/{id:[0-9]+}/answer', [MemberController::class, 'answer'])->add(new RoleGuard('sales.create'));
    // The same as on the web POS.
    $group->get('/sales/products', [SalesController::class, 'searchProducts']);
    $group->get('/sales/options', [SalesController::class, 'options']);
    $group->get('/sales/mine', [SaleEditController::class, 'mine'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/sales/{id:[0-9]+}', [SaleEditController::class, 'show']);
    $group->post('/sales/{id:[0-9]+}/edit-requests', [SaleEditController::class, 'store'])
        ->add(new RoleGuard('sales.create'));
    $group->post('/sales/{id:[0-9]+}/payment-fix', [SalesController::class, 'fixPayment'])
        ->add(new RoleGuard('sales.create'));
    $group->post('/sale-edits/{id:[0-9]+}/cancel', [SaleEditController::class, 'cancel'])
        ->add(new RoleGuard('sales.create'));
    foreach (['state' => 'get', 'summary' => 'get', 'open' => 'post', 'skip' => 'post', 'close' => 'post'] as $action => $method) {
        $group->$method("/drawer/{$action}", [DrawerController::class, $action])
            ->add(new RoleGuard('sales.create'));
    }

    // Receiving consignors' goods and counting stock on the device: the web's endpoints and permissions.
    $group->get('/consignors/options', [ConsignorController::class, 'options'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive/quote', [ReceiveController::class, 'quote'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive', [ReceiveController::class, 'store'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive/existing', [ReceiveController::class, 'existing'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/history', [ReceiveController::class, 'history'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/docs', [ReceiveController::class, 'documents'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/docs/{id:[0-9]+}', [ReceiveController::class, 'document'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive/docs/{id:[0-9]+}/cancel', [ReceiveController::class, 'cancel'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/requests', [ReceiveController::class, 'requests'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive/requests/{id:[0-9]+}/reject', [ReceiveController::class, 'rejectRequest'])
        ->add(new RoleGuard('receive.create'));

    $group->get('/stockcounts', [StockCountController::class, 'index'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/stockcounts/open-round', [StockCountController::class, 'openRound']);
    $group->get('/stockcounts/{id:[0-9]+}', [StockCountController::class, 'show'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/stockcounts/{id:[0-9]+}/lookup', [StockCountController::class, 'lookup'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/stockcounts/{id:[0-9]+}/search', [StockCountController::class, 'search'])
        ->add(new RoleGuard('stockcount.create'));
    $group->post('/stockcounts/{id:[0-9]+}/barcode', [StockCountController::class, 'assignBarcode'])
        ->add(new RoleGuard('stockcount.create'));
    $group->post('/products/{id:[0-9]+}/photo', [StockCountController::class, 'savePhoto'])
        ->add(new RoleGuard('stockcount.create'));
    // Counting one product with no round open (migration 0077): a difference needs a reason; more than
    // 10 pieces off waits for a manager. Same as on the web.
    $group->post('/products/{id:[0-9]+}/quick-count', [StockCountController::class, 'quickCount'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/stockcounts/items', [StockCountController::class, 'itemCounts'])
        ->add(new RoleGuard('stockcount.create'));
    $group->post('/stockcounts/items/{id:[0-9]+}/approve', [StockCountController::class, 'approveItem'])
        ->add(new RoleGuard('stockcount.approve'));
    $group->post('/stockcounts/items/{id:[0-9]+}/reject', [StockCountController::class, 'rejectItem'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/inventory/lookup', [InventoryController::class, 'lookup'])
        ->add(new RoleGuard('stockcount.approve'));
    $group->get('/inventory/search', [InventoryController::class, 'search'])
        ->add(new RoleGuard('stockcount.approve'));
    $group->post('/inventory/{id:[0-9]+}/assign-barcode', [InventoryController::class, 'assignBarcode'])
        ->add(new RoleGuard('purchase.create'));
})->add(new ReadOnlyGuard())->add(new DeviceAuthMiddleware());

// ---- Mobile app for everyone who is not selling (docs/android-mobile-app.md): paired by its owner on the web ----
$app->post('/api/mobile/v1/pair/start', [MobileController::class, 'pairStart']);
$app->post('/api/mobile/v1/pair/status', [MobileController::class, 'pairStatus']);
// The app opens the full web system signed in as the device's owner (its token in the POST body).
$app->post('/api/auth/mobile-web', [MobileController::class, 'openWeb']);
$app->group('/api/mobile/v1', function ($group) {
    $group->get('/me', [MobileController::class, 'me']);
    $group->get('/sync', [MobileController::class, 'sync']);
    $group->post('/unpair', [MobileController::class, 'unpair']);
    $group->get('/background', [SettingsController::class, 'posBackgroundImage']);
})->add(new MobileAuthMiddleware());

// ---- Sign-in through RVC-ONE (SSO) ----
$app->get('/auth/login', [SsoController::class, 'start']);
$app->post('/auth/callback', [SsoController::class, 'callback']);
$app->get('/auth/callback', [SsoController::class, 'cancelled']);

// ---- Authenticated API ----
$app->group('/api', function ($group) {
    $group->post('/auth/logout', [AuthController::class, 'logout']);
    $group->get('/auth/me', [AuthController::class, 'me']);
    $group->post('/auth/role', [AuthController::class, 'switchRole']);
    $group->get('/auth/qr/info', [AuthController::class, 'qrInfo']);
    $group->post('/auth/qr/approve', [AuthController::class, 'qrApprove']);

    $group->get('/my/passbook', [MyConsignorController::class, 'passbook'])
        ->add(new RoleGuard('consignor.portal'));
    $group->get('/my/products', [MyConsignorController::class, 'products'])
        ->add(new RoleGuard('consignor.portal'));
    $group->get('/my/requests', [MyConsignorController::class, 'requests'])
        ->add(new RoleGuard('consignor.portal'));
    $group->post('/my/requests', [MyConsignorController::class, 'storeRequest'])
        ->add(new RoleGuard('consignor.portal'));
    $group->post('/my/requests/{id:[0-9]+}/cancel', [MyConsignorController::class, 'cancelRequest'])
        ->add(new RoleGuard('consignor.portal'));
    $group->post('/my/requests/{id:[0-9]+}/delete', [MyConsignorController::class, 'deleteRequest'])
        ->add(new RoleGuard('consignor.portal'));
    $group->post('/my/requests/{id:[0-9]+}/restore', [MyConsignorController::class, 'restoreRequest'])
        ->add(new RoleGuard('consignor.portal'));
    $group->post('/my/quote', [ReceiveController::class, 'quote'])
        ->add(new RoleGuard('consignor.portal'));
    // The mobile app: every signed-in user pairs their own phones and tablets (no permission needed).
    $group->get('/my/mobile-devices', [MobileController::class, 'myDevices']);
    $group->post('/my/mobile-devices/pair', [MobileController::class, 'pair']);
    $group->post('/my/mobile-devices/{id:[0-9]+}/revoke', [MobileController::class, 'revoke']);
    // เชื่อมต่อ Claude (MCP): every signed-in user makes tokens for themself; they work with that user's own permissions.
    $group->get('/my/api-tokens', [ApiTokenController::class, 'index']);
    $group->post('/my/api-tokens', [ApiTokenController::class, 'store']);
    $group->post('/my/api-tokens/{id:[0-9]+}/revoke', [ApiTokenController::class, 'revoke']);

    $group->get('/dashboard', [DashboardController::class, 'index']);
    $group->get('/dashboard/sales-chart', [DashboardController::class, 'salesChart']);
    $group->get('/dashboard/detail/{key:[a-z_]+}', [DashboardController::class, 'detail']);

    $group->get('/consignors', [ConsignorController::class, 'index']);
    $group->get('/consignors/options', [ConsignorController::class, 'options']);
    $group->get('/consignors/directory', [ConsignorController::class, 'directory'])
        ->add(new RoleGuard('consignors.create'));
    $group->post('/consignors/from-oa', [ConsignorController::class, 'importFromOa'])
        ->add(new RoleGuard('consignors.create'));
    $group->get('/consignors/{id}', [ConsignorController::class, 'show']);
    $group->get('/consignors/{id}/passbook', [ConsignorController::class, 'passbook']);
    $group->post('/consignors', [ConsignorController::class, 'store'])
        ->add(new RoleGuard('consignors.create'));
    $group->post('/consignors/{id:[0-9]+}/adjust-balance', [ConsignorController::class, 'adjustBalance']);

    $group->get('/products/barcode/{code}', [ReceiveController::class, 'lookupBarcode']);
    $group->post('/receive/quote', [ReceiveController::class, 'quote']);
    $group->post('/receive', [ReceiveController::class, 'store'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive/existing', [ReceiveController::class, 'existing'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/history', [ReceiveController::class, 'history'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/docs', [ReceiveController::class, 'documents'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/docs/{id:[0-9]+}', [ReceiveController::class, 'document'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive/docs/{id:[0-9]+}/cancel', [ReceiveController::class, 'cancel'])
        ->add(new RoleGuard('receive.create'));
    $group->put('/receive/items/{id:[0-9]+}', [ReceiveController::class, 'updateItem'])
        ->add(new RoleGuard('receive.create'));
    $group->get('/receive/requests',[ReceiveController::class, 'requests'])
        ->add(new RoleGuard('receive.create'));
    $group->post('/receive/requests/{id:[0-9]+}/reject', [ReceiveController::class, 'rejectRequest'])
        ->add(new RoleGuard('receive.create'));

    $group->get('/returns/stock/{id}', [ReturnController::class, 'stockFor']);
    $group->post('/returns', [ReturnController::class, 'store'])
        ->add(new RoleGuard('return.create'));
    $group->get('/returns/backdate', [ReturnController::class, 'backdatePreview'])
        ->add(new RoleGuard('return.backdate'));
    $group->post('/returns/backdate', [ReturnController::class, 'backdate'])
        ->add(new RoleGuard('return.backdate'));
    $group->get('/returns/docs', [ReturnController::class, 'documents'])
        ->add(new RoleGuard('return.create'));
    $group->get('/returns/docs/{id:[0-9]+}', [ReturnController::class, 'document'])
        ->add(new RoleGuard('return.create'));
    $group->post('/returns/docs/{id:[0-9]+}/cancel', [ReturnController::class, 'cancel'])
        ->add(new RoleGuard('return.create'));

    $group->get('/sales/products', [SalesController::class, 'searchProducts']);
    $group->get('/sales/options', [SalesController::class, 'options']);
    $group->post('/sales', [SalesController::class, 'store'])
        ->add(new RoleGuard('sales.create'));
    // Bundle promotions (migration 0086): the POS asks for the cart's discount as it changes.
    $group->post('/sales/promo-quote', [PromoController::class, 'quote'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/sales/promos', [PromoController::class, 'running'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/promos', [PromoController::class, 'index'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/promos/items', [PromoController::class, 'items'])
        ->add(new RoleGuard('reports.view'));
    $group->post('/promos', [PromoController::class, 'create']);
    $group->put('/promos/{id:[0-9]+}', [PromoController::class, 'update']);
    $group->post('/promos/{id:[0-9]+}/active', [PromoController::class, 'setActive']);
    $group->post('/promos/{id:[0-9]+}/delete', [PromoController::class, 'delete']);
    $group->get('/sales/mine', [SaleEditController::class, 'mine'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/sales/{id:[0-9]+}', [SaleEditController::class, 'show']);
    $group->post('/sales/{id:[0-9]+}/edit-requests', [SaleEditController::class, 'store'])
        ->add(new RoleGuard('sales.create'));
    $group->post('/sales/{id:[0-9]+}/payment-fix', [SalesController::class, 'fixPayment'])
        ->add(new RoleGuard('sales.create'));
    $group->post('/sale-edits/{id:[0-9]+}/cancel', [SaleEditController::class, 'cancel'])
        ->add(new RoleGuard('sales.create'));
    // Store members and points (migration 0088).
    $group->get('/sales/members', [MemberController::class, 'posSearch'])->add(new RoleGuard('sales.create'));
    $group->get('/sales/members/{oa:[0-9]+}', [MemberController::class, 'posPick'])->add(new RoleGuard('sales.create'));
    $group->get('/sales/member-card/{id:[0-9]+}', [MemberController::class, 'posCard'])->add(new RoleGuard('sales.create'));
    $group->post('/sales/points/hold', [MemberController::class, 'hold'])->add(new RoleGuard('sales.create'));
    $group->post('/sales/points/release', [MemberController::class, 'release'])->add(new RoleGuard('sales.create'));
    $group->get('/sales/redeems', [MemberController::class, 'posRedeems'])->add(new RoleGuard('sales.create'));
    $group->post('/sales/surveys/{id:[0-9]+}/answer', [MemberController::class, 'answer'])->add(new RoleGuard('sales.create'));
    $group->get('/members', [MemberController::class, 'index'])->add(new RoleGuard('members.view'));
    $group->get('/members/stats', [MemberController::class, 'stats'])->add(new RoleGuard('members.view'));
    $group->get('/members/settings', [MemberController::class, 'settings'])->add(new RoleGuard('members.view'));
    $group->put('/members/settings', [MemberController::class, 'saveSettings'])->add(new RoleGuard('members.view'));
    $group->get('/members/{oa:[0-9]+}', [MemberController::class, 'show'])->add(new RoleGuard('members.view'));
    $group->get('/members/{oa:[0-9]+}/points', [MemberController::class, 'points'])->add(new RoleGuard('members.view'));
    $group->get('/members/{oa:[0-9]+}/purchases', [MemberController::class, 'purchases'])->add(new RoleGuard('members.view'));
    $group->post('/members/{oa:[0-9]+}/adjust', [MemberController::class, 'adjust'])->add(new RoleGuard('members.view'));
    $group->get('/point-redeems', [MemberController::class, 'redeems'])->add(new RoleGuard('reports.view'));
    $group->get('/point-redeems/items', [MemberController::class, 'redeemItems'])->add(new RoleGuard('reports.view'));
    $group->post('/point-redeems', [MemberController::class, 'redeemSave']);
    $group->put('/point-redeems/{id:[0-9]+}', [MemberController::class, 'redeemSave']);
    $group->post('/point-redeems/{id:[0-9]+}/active', [MemberController::class, 'redeemActive']);
    $group->post('/point-redeems/{id:[0-9]+}/delete', [MemberController::class, 'redeemDelete']);
    $group->get('/surveys', [MemberController::class, 'surveys'])->add(new RoleGuard('members.view'));
    $group->get('/surveys/{id:[0-9]+}/results', [MemberController::class, 'surveyResults'])->add(new RoleGuard('members.view'));
    $group->post('/surveys', [MemberController::class, 'surveySave']);
    $group->put('/surveys/{id:[0-9]+}', [MemberController::class, 'surveySave']);
    $group->post('/surveys/{id:[0-9]+}/active', [MemberController::class, 'surveyActive']);
    $group->post('/surveys/{id:[0-9]+}/delete', [MemberController::class, 'surveyDelete']);
    $group->get('/sale-edits', [SaleEditController::class, 'index'])
        ->add(new RoleGuard('sales.edit.approve'));
    $group->post('/sale-edits/{id:[0-9]+}/approve', [SaleEditController::class, 'approve'])
        ->add(new RoleGuard('sales.edit.approve'));
    $group->post('/sale-edits/{id:[0-9]+}/reject', [SaleEditController::class, 'reject'])
        ->add(new RoleGuard('sales.edit.approve'));
    $group->post('/sales/{id:[0-9]+}/direct-edit', [SaleEditController::class, 'direct'])
        ->add(new RoleGuard('sales.edit.approve'));
    $group->post('/sales/{id:[0-9]+}/edit-impact', [SaleEditController::class, 'impact'])
        ->add(new RoleGuard('sales.edit.approve'));
    $group->put('/sales/{id:[0-9]+}/payments', [DrawerController::class, 'editPayments'])
        ->add(new RoleGuard('drawer.manage'));

    $group->get('/drawer/state', [DrawerController::class, 'state'])
        ->add(new RoleGuard('sales.create'));
    $group->post('/drawer/open', [DrawerController::class, 'open'])
        ->add(new RoleGuard('sales.create'));
    $group->post('/drawer/skip', [DrawerController::class, 'skip'])
        ->add(new RoleGuard('sales.create'));
    $group->post('/drawer/close', [DrawerController::class, 'close'])
        ->add(new RoleGuard('sales.create'));
    $group->get('/drawer/summary', [DrawerController::class, 'summary'])
        ->add(new RoleGuard('sales.create'));
    $group->put('/drawer/{date}/opening', [DrawerController::class, 'adjustOpening'])
        ->add(new RoleGuard('drawer.manage'));
    $group->get('/drawer/behavior', [DrawerController::class, 'behavior'])
        ->add(new RoleGuard('drawer.manage'));

    $group->get('/closing', [ClosingController::class, 'index'])
        ->add(new RoleGuard('closing.submit'));
    $group->get('/closing/{date}', [ClosingController::class, 'show'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}', [ClosingController::class, 'submit'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/purchases/{id:[0-9]+}', [ClosingController::class, 'purchaseDrawer'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/payouts/{id:[0-9]+}', [ClosingController::class, 'payoutDrawer'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/payouts/{id:[0-9]+}/method', [ClosingController::class, 'payoutMethod'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/wages/{id:[0-9]+}', [ClosingController::class, 'wageDrawer'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/opening', [ClosingController::class, 'opening'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/counted', [ClosingController::class, 'counted'])
        ->add(new RoleGuard('closing.submit'));
    $group->get('/closing/{date}/pay-options', [ClosingController::class, 'payOptions'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/wages', [ClosingController::class, 'payWage'])
        ->add(new RoleGuard('closing.submit'));
    $group->get('/closing/{date}/payout-sales', [ClosingController::class, 'payoutSales'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/payouts', [ClosingController::class, 'payPayout'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/payouts/{id:[0-9]+}/approve', [ClosingController::class, 'approvePayout'])
        ->add(new RoleGuard('closing.submit'));
    $group->get('/closing/{date}/payout-all', [ClosingController::class, 'payoutAllPreview'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/payout-all', [ClosingController::class, 'payoutAll'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/account', [ClosingController::class, 'account'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/skip', [ClosingController::class, 'skip'])
        ->add(new RoleGuard('closing.submit'));
    $group->post('/closing/{date}/verify', [ClosingController::class, 'verify'])
        ->add(new RoleGuard('closing.manage'));
    // A special opening day on a day off, or a normal day the store did not open (StoreDayService).
    $group->put('/store-days/{date}', [ClosingController::class, 'setStoreDay'])
        ->add(new RoleGuard('closing.manage'));
    $group->put('/closing-roster', [ClosingController::class, 'setRoster'])
        ->add(new RoleGuard('closing.manage'));

    $group->get('/wages', [WageController::class, 'index'])
        ->add(new RoleGuard('wages.manage'));
    $group->post('/wages', [WageController::class, 'store'])
        ->add(new RoleGuard('wages.manage'));
    $group->post('/wages/{id:[0-9]+}/cancel', [WageController::class, 'cancel'])
        ->add(new RoleGuard('wages.manage'));

    $group->get('/pos-import', [PosImportController::class, 'index'])
        ->add(new RoleGuard('sales.import'));
    $group->post('/pos-import', [PosImportController::class, 'store'])
        ->add(new RoleGuard('sales.import'));
    $group->get('/pos-import/{id:[0-9]+}', [PosImportController::class, 'show'])
        ->add(new RoleGuard('sales.import'));
    $group->put('/pos-import/{id:[0-9]+}/payments', [PosImportController::class, 'payments'])
        ->add(new RoleGuard('sales.import'));
    $group->post('/pos-import/{id:[0-9]+}/cancel', [PosImportController::class, 'cancel'])
        ->add(new RoleGuard('sales.import.cancel'));
    $group->get('/pos-import/{id:[0-9]+}/items/{item:[0-9]+}/pairs', [PosImportController::class, 'linePairs'])
        ->add(new RoleGuard('sales.import.cancel'));
    $group->post('/pos-import/{id:[0-9]+}/items/{item:[0-9]+}/repair', [PosImportController::class, 'repair'])
        ->add(new RoleGuard('sales.import.cancel'));
    $group->post('/pos-import/analyze',[PosImportController::class, 'analyze'])
        ->add(new RoleGuard('sales.import'));
    $group->get('/pos-import/models', [PosImportController::class, 'models'])
        ->add(new RoleGuard('sales.import'));
    $group->post('/pos-import/suggest', [PosImportController::class, 'suggest'])
        ->add(new RoleGuard('sales.import'));
    $group->get('/pos-import/previous', [PosImportController::class, 'previous'])
        ->add(new RoleGuard('sales.import'));
    $group->get('/pos-import/products', [PosImportController::class, 'products'])
        ->add(new RoleGuard('sales.import'));
    $group->get('/pos-import/mappings', [PosImportController::class, 'mappings'])
        ->add(new RoleGuard('sales.import'));
    $group->delete('/pos-import/mappings/{id:[0-9]+}', [PosImportController::class, 'deleteMapping'])
        ->add(new RoleGuard('sales.import'));

    $group->get('/withdrawals', [WithdrawController::class, 'index']);
    $group->get('/withdrawals/{id:[0-9]+}', [WithdrawController::class, 'show']);
    $group->get('/consignors/{id:[0-9]+}/accrued', [WithdrawController::class, 'accrued']);
    $group->post('/withdrawals', [WithdrawController::class, 'store'])
        ->add(new RoleGuard('withdraw.create'));
    $group->post('/withdrawals/{id}/approve', [WithdrawController::class, 'approve'])
        ->add(new RoleGuard('withdraw.approve'));
    $group->post('/withdrawals/{id:[0-9]+}/cancel', [WithdrawController::class, 'cancel']);
    $group->put('/withdrawals/{id:[0-9]+}', [WithdrawController::class, 'edit']);

    $group->get('/holds', [ConsignorHoldController::class, 'index'])
        ->add(new RoleGuard('hold.manage'));
    $group->get('/holds/expected', [ConsignorHoldController::class, 'expected'])
        ->add(new RoleGuard('hold.manage'));
    $group->post('/holds/payouts', [ConsignorHoldController::class, 'pay'])
        ->add(new RoleGuard('hold.manage'));
    $group->post('/holds/payouts/{id:[0-9]+}/cancel', [ConsignorHoldController::class, 'cancelPayout'])
        ->add(new RoleGuard('hold.manage'));
    $group->post('/holds/checks', [ConsignorHoldController::class, 'check'])
        ->add(new RoleGuard('hold.manage'));

    $group->get('/stockcounts', [StockCountController::class, 'index']);
    $group->get('/stockcounts/open-round', [StockCountController::class, 'openRound']);
    $group->get('/stockcounts/discontinued', [StockCountController::class, 'discontinued']);
    $group->post('/products/{id:[0-9]+}/discontinued', [StockCountController::class, 'setDiscontinued']);
    $group->post('/products/{id:[0-9]+}/return-all', [ReturnController::class, 'returnAll']);
    // Counting the whole store in open / closed rounds was removed: old rounds are read-only history.
    $group->get('/stockcounts/{id:[0-9]+}', [StockCountController::class, 'show']);
    // Counting one product with no round open; a difference over 10 pieces waits for a manager (migration 0077).
    $group->post('/products/{id:[0-9]+}/quick-count', [StockCountController::class, 'quickCount'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/stockcounts/sheet', [StockCountController::class, 'sheet'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/stockcounts/items', [StockCountController::class, 'itemCounts'])
        ->add(new RoleGuard('stockcount.create'));
    $group->post('/stockcounts/items/{id:[0-9]+}/approve', [StockCountController::class, 'approveItem'])
        ->add(new RoleGuard('stockcount.approve'));
    $group->post('/stockcounts/items/{id:[0-9]+}/reject', [StockCountController::class, 'rejectItem'])
        ->add(new RoleGuard('stockcount.create'));
    // Admin / manager: the product is gone (e.g. below zero) — counted at 0 with the reason found.
    // Sale groups (migration 0084): look-alike goods sold and counted as one; admin / manager set them up.
    $group->get('/sale-groups', [SaleGroupController::class, 'index']);
    $group->post('/sale-groups', [SaleGroupController::class, 'create']);
    $group->put('/sale-groups/{id:[0-9]+}', [SaleGroupController::class, 'update']);
    $group->post('/sale-groups/{id:[0-9]+}/delete', [SaleGroupController::class, 'delete']);
    $group->post('/sale-groups/{id:[0-9]+}/count', [StockCountController::class, 'groupCount'])
        ->add(new RoleGuard('stockcount.create'));
    $group->post('/products/{id:[0-9]+}/sold-out', [StockCountController::class, 'soldOut'])
        ->add(new RoleGuard('stockcount.approve'));
    // Admin / manager correct what was counted on an approved count, with a reason (migration 0082).
    $group->post('/stockcounts/lines/{id:[0-9]+}/edit', [StockCountController::class, 'editCount']);
    $group->post('/stockcounts/lines/{id:[0-9]+}/cancel', [StockCountController::class, 'cancelCount']);
    $group->get('/stockcounts/{id:[0-9]+}/lookup', [StockCountController::class, 'lookup'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/stockcounts/{id:[0-9]+}/search', [StockCountController::class, 'search'])
        ->add(new RoleGuard('stockcount.create'));
    $group->post('/stockcounts/{id:[0-9]+}/barcode', [StockCountController::class, 'assignBarcode'])
        ->add(new RoleGuard('stockcount.create'));
    $group->post('/products/{id:[0-9]+}/photo', [StockCountController::class, 'savePhoto'])
        ->add(new RoleGuard('stockcount.create'));
    $group->get('/products/{id:[0-9]+}/photo', [StockCountController::class, 'photo']);
    $group->post('/products/{id:[0-9]+}/photo/thumb', [StockCountController::class, 'saveThumb']);

    $group->get('/capital', [CapitalController::class, 'index'])
        ->add(new RoleGuard('capital.manage'));
    $group->post('/capital', [CapitalController::class, 'store'])
        ->add(new RoleGuard('capital.manage'));
    $group->post('/capital/{id:[0-9]+}/cancel', [CapitalController::class, 'cancel'])
        ->add(new RoleGuard('capital.manage'));

    // Month-end closing (migration 0085): figures kept per month, store goods carried forward.
    $group->get('/monthly-closings', [MonthlyClosingController::class, 'index'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/monthly-closings/{month:[0-9]{4}-[0-9]{2}}', [MonthlyClosingController::class, 'show'])
        ->add(new RoleGuard('reports.view'));
    $group->post('/monthly-closings/{month:[0-9]{4}-[0-9]{2}}/close', [MonthlyClosingController::class, 'close'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/reports/capital/source', [ReportsController::class, 'capitalSource'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/reports/statement/source', [ReportsController::class, 'statementSource'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/reports/{type}', [ReportsController::class, 'show'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/reports/{type}/export', [ReportsController::class, 'export'])
        ->add(new RoleGuard('reports.export'));

    $group->get('/inventory', [InventoryController::class, 'index'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/lookup', [InventoryController::class, 'lookup'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/search', [InventoryController::class, 'search'])
        ->add(new RoleGuard('reports.view'));
    $group->post('/inventory/{id:[0-9]+}/assign-barcode', [InventoryController::class, 'assignBarcode'])
        ->add(new RoleGuard('purchase.create'));

    // A phone as a barcode scanner for a computer: the computer side needs the inventory
    // page; any signed-in phone holding the link's code may send barcodes to it.
    $group->post('/scan-links', [ScanLinkController::class, 'open'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/scan-links/{code:[a-f0-9]{32}}/codes', [ScanLinkController::class, 'codes'])
        ->add(new RoleGuard('reports.view'));
    $group->post('/scan-links/{code:[a-f0-9]{32}}/close', [ScanLinkController::class, 'close'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/scan-links/{code:[a-f0-9]{32}}', [ScanLinkController::class, 'join']);
    $group->post('/scan-links/{code:[a-f0-9]{32}}/codes', [ScanLinkController::class, 'send']);

    $group->get('/inventory/{id:[0-9]+}/movements', [InventoryController::class, 'movements'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/{id:[0-9]+}/counts', [InventoryController::class, 'counts'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/{id:[0-9]+}/ledger', [InventoryController::class, 'ledger'])
        ->add(new RoleGuard('reports.view'));
    $group->post('/inventory/{id:[0-9]+}/old-stock', [InventoryController::class, 'oldStock'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/old-stock', [InventoryController::class, 'oldStock'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/inventory/supplier-options', [InventoryController::class, 'supplierOptions'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/purchase-orders', [InventoryController::class, 'createOrders'])
        ->add(new RoleGuard('purchase.create'));
    // ร้าน/ผู้ขาย: names merged under one main name, aliases (migration 0074). Admin / manager edit.
    $group->get('/suppliers', [SupplierController::class, 'index'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/suppliers/merge', [SupplierController::class, 'merge'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/suppliers/aliases', [SupplierController::class, 'addAlias'])
        ->add(new RoleGuard('purchase.create'));
    $group->delete('/suppliers/aliases/{id:[0-9]+}', [SupplierController::class, 'removeAlias'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/suppliers/update', [SupplierController::class, 'update'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/inventory/low-stock', [InventoryController::class, 'lowStock'])
        ->add(new RoleGuard('purchase.create'));
    $group->put('/inventory/low-stock-threshold', [InventoryController::class, 'setLowStockThreshold'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/low-stock/suggest', [InventoryController::class, 'suggestLowStock'])
        ->add(new RoleGuard('reports.view'));
    $group->put('/inventory/low-stock/lines', [InventoryController::class, 'applyLowStock'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/order-check',[InventoryController::class, 'orderCheck'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/document',[InventoryController::class, 'document'])
        ->add(new RoleGuard('reports.view'));
    $group->get('/inventory/zero-cost', [InventoryController::class, 'zeroCost'])
        ->add(new RoleGuard('reports.view'));
    $group->post('/inventory/zero-cost', [InventoryController::class, 'fillZeroCost'])
        ->add(new RoleGuard('reports.view'));
    $group->put('/inventory/{id:[0-9]+}/barcodes', [InventoryController::class, 'updateBarcodes'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/inventory/{id:[0-9]+}/name-options', [InventoryController::class, 'nameOptions'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/{id:[0-9]+}/consign',[InventoryController::class, 'convertToConsignment'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/{id:[0-9]+}/held-barcodes/release', [InventoryController::class, 'releaseHeldBarcode']);
    $group->post('/inventory/{id:[0-9]+}/no-barcode', [InventoryController::class, 'setNoBarcode'])
        ->add(new RoleGuard('purchase.create'));
    // The same save as the phone's photo, for those who may edit products on this page.
    $group->post('/inventory/{id:[0-9]+}/photo', [StockCountController::class, 'savePhoto'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/{id:[0-9]+}/photo/restore', [InventoryController::class, 'restorePhoto'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/merge', [InventoryController::class, 'merge'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/inventory/{id:[0-9]+}/split', [ProductSplitController::class, 'info'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/{id:[0-9]+}/split', [ProductSplitController::class, 'split'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/splits/{id:[0-9]+}/cancel', [ProductSplitController::class, 'cancel'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/inventory/{id:[0-9]+}/damage', [DamageController::class, 'info'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/{id:[0-9]+}/damage', [DamageController::class, 'record'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/inventory/damages/{id:[0-9]+}/cancel', [DamageController::class, 'cancel'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/inventory/damages/report', [DamageController::class, 'report'])
        ->add(new RoleGuard('reports.view'));
    // Corrections of the stock card's "ปรับยอด" rows (migration 0076): same right as approving a count.
    $group->post('/inventory/{id:[0-9]+}/stock-adjustments', [StockAdjustmentController::class, 'create'])
        ->add(new RoleGuard('stockcount.approve'));
    $group->put('/inventory/stock-adjustments/{id:[0-9]+}', [StockAdjustmentController::class, 'update'])
        ->add(new RoleGuard('stockcount.approve'));
    $group->post('/inventory/stock-adjustments/{id:[0-9]+}/cancel', [StockAdjustmentController::class, 'cancel'])
        ->add(new RoleGuard('stockcount.approve'));
    $group->post('/inventory/{id:[0-9]+}/claim-sales', [InventoryController::class, 'claimStoreSales'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/consignors/{id:[0-9]+}/unclaimed-sales', [InventoryController::class, 'unclaimedSales']);
    $group->post('/consignors/{id:[0-9]+}/claim-sales', [InventoryController::class, 'claimConsignorSales']);

    $group->get('/settings', [SettingsController::class, 'show'])
        ->add(new RoleGuard('settings.view'));
    $group->put('/settings', [SettingsController::class, 'update'])
        ->add(new RoleGuard('settings.edit'));
    $group->post('/settings/pos-background', [SettingsController::class, 'uploadPosBackground'])
        ->add(new RoleGuard('settings.edit'));
    $group->get('/pos-background', [SettingsController::class, 'posBackgroundImage']);

    $group->get('/users', [UsersController::class, 'index'])
        ->add(new RoleGuard('settings.edit'));
    $group->post('/users', [UsersController::class, 'store'])
        ->add(new RoleGuard('settings.edit'));
    $group->post('/users/from-oa', [UsersController::class, 'storeFromOa'])
        ->add(new RoleGuard('settings.edit'));
    $group->put('/users/{id:[0-9]+}', [UsersController::class, 'update'])
        ->add(new RoleGuard('settings.edit'));
    $group->post('/users/{id:[0-9]+}/impersonate', [AuthController::class, 'impersonate'])
        ->add(new RoleGuard('settings.edit'));

    $group->get('/oa/status', [OaAdminController::class, 'status'])
        ->add(new RoleGuard('settings.edit'));
    $group->put('/oa/secret', [OaAdminController::class, 'saveSecret'])
        ->add(new RoleGuard('settings.edit'));
    $group->put('/oa/sync-type', [OaAdminController::class, 'saveSyncType'])
        ->add(new RoleGuard('settings.edit'));
    $group->get('/oa/users',[OaAdminController::class, 'search'])
        ->add(new RoleGuard('settings.edit'));
    $group->post('/oa/sync', [OaAdminController::class, 'sync'])
        ->add(new RoleGuard('settings.edit'));

    $group->get('/admin/migrations', [MigrationsController::class, 'index'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/migrations/run', [MigrationsController::class, 'run'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/migrations/rollback', [MigrationsController::class, 'rollback'])
        ->add(new RoleGuard('migrations.manage'));

    // ตรวจสอบความปลอดภัย (web shells, exposed files, installer lock) — admins only.
    $group->get('/admin/security/scan', [SecurityController::class, 'scan'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/security/baseline', [SecurityController::class, 'baseline'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/security/repair', [SecurityController::class, 'repair'])
        ->add(new RoleGuard('migrations.manage'));
    $group->get('/admin/security/inspect', [SecurityController::class, 'inspect'])
        ->add(new RoleGuard('migrations.manage'));
    $group->get('/admin/security/quarantine', [SecurityController::class, 'quarantineList'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/security/quarantine', [SecurityController::class, 'quarantine'])
        ->add(new RoleGuard('migrations.manage'));
    $group->get('/admin/security/quarantine/{id}', [SecurityController::class, 'quarantined'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/security/quarantine/{id}/restore', [SecurityController::class, 'restore'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/security/quarantine/{id}/delete', [SecurityController::class, 'destroy'])
        ->add(new RoleGuard('migrations.manage'));

    // อัปเดตระบบจาก git (fetch + reset --hard) — admins only; then the page runs the pending migrations (migrate).
    $group->get('/admin/update', [SelfUpdateController::class, 'index'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/update/check', [SelfUpdateController::class, 'check'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/update/run', [SelfUpdateController::class, 'run'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/update/migrate', [SelfUpdateController::class, 'migrate'])
        ->add(new RoleGuard('migrations.manage'));

    $group->get('/admin/backups', [BackupController::class, 'index'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/backups', [BackupController::class, 'create'])
        ->add(new RoleGuard('migrations.manage'));
    $group->get('/admin/backups/{id:[a-z0-9_-]+}/download', [BackupController::class, 'download'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/backups/{id:[a-z0-9_-]+}/restore', [BackupController::class, 'restore'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/backups/{id:[a-z0-9_-]+}/delete', [BackupController::class, 'delete'])
        ->add(new RoleGuard('migrations.manage'));
    // Bringing a backup file back by upload (a bundle .zip, database.sql / .sql.gz, or a .zip of files).
    $group->post('/admin/backups/import/chunk', [BackupController::class, 'importChunk'])
        ->add(new RoleGuard('migrations.manage'));
    $group->post('/admin/backups/import/finish', [BackupController::class, 'importFinish'])
        ->add(new RoleGuard('migrations.manage'));

    // อุปกรณ์ POS (Android): pairing by code, who each device sells as, sales it could not book.
    $group->get('/devices', [DeviceAdminController::class, 'index'])
        ->add(new RoleGuard('devices.manage'));
    $group->post('/devices/app/chunk', [AppReleaseController::class, 'chunk'])
        ->add(new RoleGuard('devices.manage'));
    $group->post('/devices/app/finish', [AppReleaseController::class, 'finish'])
        ->add(new RoleGuard('devices.manage'));
    $group->post('/devices/pair', [DeviceAdminController::class, 'pair'])
        ->add(new RoleGuard('devices.manage'));
    $group->put('/devices/{id:[0-9]+}', [DeviceAdminController::class, 'update'])
        ->add(new RoleGuard('devices.manage'));
    $group->post('/devices/{id:[0-9]+}/revoke', [DeviceAdminController::class, 'revoke'])
        ->add(new RoleGuard('devices.manage'));
    $group->put('/devices/{id:[0-9]+}/users/{userId:[0-9]+}/pin', [DeviceAdminController::class, 'pin'])
        ->add(new RoleGuard('devices.manage'));
    $group->get('/devices/{id:[0-9]+}/sales', [DeviceAdminController::class, 'sales'])
        ->add(new RoleGuard('devices.manage'));
    $group->post('/device-sales/{id:[0-9]+}/retry', [DeviceAdminController::class, 'retry'])
        ->add(new RoleGuard('devices.manage'));
    $group->post('/device-sales/{id:[0-9]+}/resolve', [DeviceAdminController::class, 'resolve'])
        ->add(new RoleGuard('devices.manage'));

    $group->get('/admin/audit-logs', [AuditController::class, 'index'])
        ->add(new RoleGuard('audit.view'));

    $group->get('/admin/perf', [PerfController::class, 'requests'])
        ->add(new RoleGuard('settings.edit'));
    $group->post('/admin/thumbnails', [PerfController::class, 'thumbnails'])
        ->add(new RoleGuard('settings.edit'));
    $group->get('/admin/disk', [PerfController::class, 'disk'])
        ->add(new RoleGuard('settings.edit'));
    $group->post('/admin/disk/record', [PerfController::class, 'recordDisk'])
        ->add(new RoleGuard('settings.edit'));

    $group->post('/attachments', [AttachmentController::class, 'store']);
    $group->get('/attachments/{token:[a-f0-9]{32}}', [AttachmentController::class, 'show']);

    $group->get('/purchases', [PurchaseController::class, 'index'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/purchases/{id:[0-9]+}', [PurchaseController::class, 'show'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/purchases', [PurchaseController::class, 'store'])
        ->add(new RoleGuard('purchase.create'));
    $group->put('/purchases/{id:[0-9]+}', [PurchaseController::class, 'update'])
        ->add(new RoleGuard('purchase.create'));
    $group->put('/purchases/{id:[0-9]+}/attachments', [PurchaseController::class, 'attachments'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/purchases/{id:[0-9]+}/place', [PurchaseController::class, 'place'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/purchases/{id:[0-9]+}/cancel', [PurchaseController::class, 'cancel'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/purchases/products', [PurchaseController::class, 'products'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/purchases/preview', [PurchaseController::class, 'preview'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/purchases/extract', [PurchaseController::class, 'extract'])
        ->add(new RoleGuard('purchase.create'));
    // ใบเบิกเงิน for purchases not paid from the drawer (migration 0095).
    $group->get('/purchase-vouchers', [PurchaseVoucherController::class, 'index'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/purchase-vouchers', [PurchaseVoucherController::class, 'store'])
        ->add(new RoleGuard('purchase.create'));
    $group->get('/purchase-vouchers/{id:[0-9]+}', [PurchaseVoucherController::class, 'show'])
        ->add(new RoleGuard('purchase.create'));
    $group->post('/purchase-vouchers/{id:[0-9]+}/cancel', [PurchaseVoucherController::class, 'cancel'])
        ->add(new RoleGuard('purchase.create'));

    $group->get('/ai/usage', [AiUsageController::class, 'summary'])
        ->add(new RoleGuard('ai.usage'));
    $group->get('/ai/usage/logs', [AiUsageController::class, 'logs'])
        ->add(new RoleGuard('ai.usage'));
    $group->get('/ai/usage/export', [AiUsageController::class, 'export'])
        ->add(new RoleGuard('ai.usage'));
    $group->put('/ai/usage/rates', [AiUsageController::class, 'updateRates'])
        ->add(new RoleGuard('ai.manage'));

    $group->get('/ai/models', [AiController::class, 'models'])
        ->add(new RoleGuard('ai.use'));
    $group->post('/ai/chat', [AiController::class, 'chat'])
        ->add(new RoleGuard('ai.use'));
    $group->post('/ai/ocr', [AiController::class, 'ocr'])
        ->add(new RoleGuard('ai.use'));
    foreach (['plan', 'items', 'summary', 'draft'] as $step) {
        $group->post("/ai/receipt/{$step}", [AiReceiptController::class, $step])
            ->add(new RoleGuard('ai.use'));
    }
    $group->get('/ai/providers', [AiController::class, 'providers'])
        ->add(new RoleGuard('ai.manage'));
    $group->post('/ai/providers', [AiController::class, 'storeProvider'])
        ->add(new RoleGuard('ai.manage'));
    $group->put('/ai/default-model', [AiController::class, 'updateDefaultModel'])
        ->add(new RoleGuard('ai.manage'));
    $group->put('/ai/ocr-model', [AiController::class, 'updateOcrModel'])
        ->add(new RoleGuard('ai.manage'));
    $group->post('/ai/providers/test', [AiController::class, 'testProvider'])
        ->add(new RoleGuard('ai.manage'));
    $group->put('/ai/providers/{id}', [AiController::class, 'updateProvider'])
        ->add(new RoleGuard('ai.manage'));
    $group->delete('/ai/providers/{id}', [AiController::class, 'deleteProvider'])
        ->add(new RoleGuard('ai.manage'));
})->add(new ReadOnlyGuard())->add(new CsrfMiddleware())->add(new AuthMiddleware());

// ---- SPA shell fallback: any other GET request serves the app shell ----
$app->get('/{path:.*}', function (Request $request, Response $response) {
    $html = file_get_contents(__DIR__ . '/app.html');
    try {
        $mode = (string) (new SettingsService(Db::connection()))->get('asset_mode');
    } catch (\Throwable $e) {
        $mode = 'development';
    }
    $response->getBody()->write(AppShell::render($html, $mode));
    // The shell names the asset versions, so it is never cached itself.
    return $response->withHeader('Content-Type', 'text/html; charset=utf-8')->withHeader('Cache-Control', 'no-cache, must-revalidate');
});

// ---- Request timing (outermost): a Server-Timing header for the browser's
// Network panel, and one line per request in storage/logs (Settings > ประสิทธิภาพ). ----
$app->add(function (Request $request, $handler) use ($sessionWait) {
    $response = $handler->handle($request);
    $total = (microtime(true) - (float) ($_SERVER['REQUEST_TIME_FLOAT'] ?? microtime(true))) * 1000;
    $response = $response->withHeader('X-App-Build', AppShell::build())->withHeader('Server-Timing', sprintf('session;desc="session wait";dur=%.0f, total;dur=%.0f', $sessionWait * 1000, $total));
    RequestLog::write($request->getMethod(), $request->getUri()->getPath(), $total, $sessionWait * 1000, $response->getStatusCode(), (int) ($_SESSION['user_id'] ?? 0));
    // Disk space: one reading a day, taken after the first signed-in request of the day is answered.
    if (!empty($_SESSION['user_id'])) {
        DiskUsageService::recordDaily(fn () => Db::connection());
    }
    // session_start() sends "Pragma: no-cache" and an Expires in 1981. Chrome reads that
    // Pragma as no-cache, so a cacheable response (a product photo) would still be asked
    // for again on every load (a 304 round trip each). Drop them where we allow caching.
    if (preg_match('/max-age=[1-9]/', $response->getHeaderLine('Cache-Control'))) {
        header_remove('Pragma');
        header_remove('Expires');
    }
    return $response;
});

$app->run();
