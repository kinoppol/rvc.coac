<?php

declare(strict_types=1);

namespace App\Services;

use App\Support\Config;
use App\Support\Db;
use App\Support\MigrationRunner;

/**
 * ตั้งค่าระบบ > อัปเดตระบบ (admins): brings the code up to date from the git remote.
 *
 * - git fetch + reset --hard to the upstream branch (never pull: no merge conflicts). Files that
 *   must survive (config/config.php, storage/, vendor/) are git-ignored, so reset leaves them alone.
 * - The git command lines are fixed here and run as an argv array through proc_open (no shell);
 *   nothing the user sends ends up in them.
 * - Database migrations are run right after the update by a second request (migrate()), so they run
 *   with the new code loaded, not the classes this request already holds from before the reset.
 * - Off with 'self_update' => false in config/config.php.
 */
class SelfUpdateService
{
    private const HISTORY_KEEP = 30;

    private string $root;

    public function __construct()
    {
        $this->root = dirname(__DIR__, 2);
    }

    /** Why the button cannot work here (null = it can). */
    public function unavailable(): ?string
    {
        if (Config::get('self_update', true) === false) {
            return 'ปิดการอัปเดตจากหน้าเว็บไว้ในไฟล์ตั้งค่า (config/config.php: self_update => false)';
        }
        if (!is_dir($this->root . '/.git')) {
            return 'ระบบนี้ไม่ได้ติดตั้งด้วย git clone (ไม่พบโฟลเดอร์ .git) จึงอัปเดตจากหน้าเว็บไม่ได้';
        }
        if (!function_exists('proc_open')) {
            return 'PHP ปิดฟังก์ชัน proc_open ไว้ (disable_functions ใน php.ini) จึงเรียก git ไม่ได้';
        }
        $r = $this->git(['--version'], 15);
        if ($r['code'] !== 0) {
            return 'ไม่พบคำสั่ง git ในเครื่องเซิร์ฟเวอร์ (หรือบัญชีที่รันเว็บเรียก git ไม่ได้)';
        }
        return null;
    }

    /**
     * Files the web server account cannot change (reset --hard would fail half way).
     * Returns a message with the fix, or null when everything is writable.
     */
    public function permissionProblem(): ?string
    {
        $bad = [];
        $skip = ['storage', 'vendor', 'node_modules'];
        $posix = function_exists('posix_geteuid') && DIRECTORY_SEPARATOR === '/';
        $uid = $posix ? posix_geteuid() : null;
        $it = new \RecursiveIteratorIterator(
            new \RecursiveCallbackFilterIterator(
                new \RecursiveDirectoryIterator($this->root, \FilesystemIterator::SKIP_DOTS),
                function (\SplFileInfo $f) use ($skip) {
                    $rel = ltrim(str_replace('\\', '/', substr($f->getPathname(), strlen($this->root))), '/');
                    return !in_array(explode('/', $rel)[0], $skip, true);
                }
            ),
            \RecursiveIteratorIterator::SELF_FIRST
        );
        $n = 0;
        foreach ($it as $f) {
            if (++$n > 50000 || count($bad) >= 5) {
                break;
            }
            $path = $f->getPathname();
            // git keeps its object files read-only on purpose: without posix, judge those by their folder.
            if (!$posix && $f->isFile() && preg_match('#[\\\\/]\.git[\\\\/]objects[\\\\/]#', $path)) {
                continue;
            }
            $ok = $posix ? @fileowner($path) === $uid : is_writable($path);
            if (!$ok) {
                $bad[] = ltrim(str_replace('\\', '/', substr($path, strlen($this->root))), '/');
            }
        }
        if (!$bad && is_writable($this->root)) {
            return null;
        }
        $who = $posix ? (posix_getpwuid((int) $uid)['name'] ?? (string) $uid) : 'บัญชีที่รันเว็บ';
        $msg = $who . ' แก้ไขไฟล์ของระบบได้ไม่ครบ เช่น ' . ($bad ? implode(', ', $bad) : '(โฟลเดอร์หลักของระบบ)');
        if ($posix) {
            $msg .= ' — แก้ครั้งเดียวบนเซิร์ฟเวอร์: sudo chown -R ' . $who . ':' . $who . ' ' . $this->root
                . ' แล้วต่อไปถ้าจะรัน git เองให้ใช้ sudo -u ' . $who . ' git ...';
        }
        return $msg;
    }

    /** What is installed now. Local only (no network), so the page opens fast. */
    public function status(): array
    {
        $head = $this->git(['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%cI'], 15);
        [$hash, $short, $subject, $date] = array_pad(explode("\x1f", trim($head['out'])), 4, '');
        $branch = trim($this->git(['rev-parse', '--abbrev-ref', 'HEAD'], 15)['out']);
        $dirty = $this->git(['status', '--porcelain', '--untracked-files=no'], 30);
        $files = [];
        // Not trim(): the first line starts with the status column (" M path").
        foreach (preg_split('/\R/', rtrim($dirty['out'])) as $line) {
            if (trim($line) !== '') {
                $files[] = trim(substr($line, 3));
            }
        }
        return [
            'commit' => $hash, 'short' => $short, 'subject' => $subject, 'date' => $date,
            'branch' => $branch, 'upstream' => $this->upstream(),
            'modified' => $files,
        ];
    }

    /** git fetch, then the commits the server does not have yet. */
    public function check(): array
    {
        $this->fetch();
        $up = $this->upstream();
        $log = $this->git(['log', '--format=%h%x1f%s%x1f%an%x1f%cI', 'HEAD..' . $up, '-n', '100'], 30);
        $commits = [];
        foreach (preg_split('/\R/', trim($log['out'])) as $line) {
            if ($line === '') {
                continue;
            }
            [$h, $s, $a, $d] = array_pad(explode("\x1f", $line), 4, '');
            $commits[] = ['short' => $h, 'subject' => $s, 'author' => $a, 'date' => $d];
        }
        $count = (int) trim($this->git(['rev-list', '--count', 'HEAD..' . $up], 30)['out']);
        return ['upstream' => $up, 'count' => $count, 'commits' => $commits] + $this->changeNotes('HEAD', $up);
    }

    /** fetch → reset --hard upstream → opcache_reset. One at a time (lock file). */
    public function update(array $user): array
    {
        $lock = fopen($this->root . '/storage/cache/self-update.lock', 'c');
        if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) {
            throw new \RuntimeException('มีการอัปเดตระบบกำลังทำงานอยู่ กรุณารอให้เสร็จก่อน');
        }
        $started = microtime(true);
        try {
            $before = trim($this->git(['rev-parse', 'HEAD'], 15)['out']);
            $fetchOut = $this->fetch();
            $up = $this->upstream();
            $notes = $this->changeNotes($before, $up);
            $count = (int) trim($this->git(['rev-list', '--count', 'HEAD..' . $up], 30)['out']);
            $reset = $this->git(['reset', '--hard', $up], 120);
            if ($reset['code'] !== 0) {
                throw new \RuntimeException('อัปเดตไฟล์ไม่สำเร็จ: ' . $this->explain($reset['out']), 0);
            }
            if (function_exists('opcache_reset')) {
                @opcache_reset();
            }
            $after = trim($this->git(['rev-parse', 'HEAD'], 15)['out']);
            try {
                $pending = count((new MigrationRunner())->pendingNames(Db::connection()));
            } catch (\Throwable) {
                $pending = null;
            }
            $result = [
                'ok' => true,
                'from' => substr($before, 0, 7), 'to' => substr($after, 0, 7), 'commits' => $count,
                'pending_migrations' => $pending,
                'seconds' => round(microtime(true) - $started, 1),
                'output' => trim($fetchOut . "\n" . $reset['out']),
            ] + $notes;
            $this->remember($result, $user);
            return $result;
        } catch (\RuntimeException $e) {
            $this->remember(['ok' => false, 'error' => $e->getMessage(), 'seconds' => round(microtime(true) - $started, 1)], $user);
            throw $e;
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    /** Pending migrations now (null when the database cannot be reached). */
    public function pendingMigrations(): ?array
    {
        try {
            return (new MigrationRunner())->pendingNames(Db::connection());
        } catch (\Throwable) {
            return null;
        }
    }

    /**
     * Runs every pending migration (after an update, or ones left pending before). The result is also
     * written on the latest history entry, so the history shows whether the database caught up.
     * @return array{ran:string[], pending:string[], error:?string}
     */
    public function migrate(): array
    {
        $runner = new MigrationRunner();
        $db = Db::connection();
        $ran = [];
        $error = null;
        try {
            $ran = $runner->runPending($db);
        } catch (\RuntimeException $e) {
            $error = $e->getMessage();
            // Those applied before the failing one stay applied (each is recorded as it finishes).
        }
        $pending = $runner->pendingNames($db);
        $rows = $this->history();
        if ($rows && !empty($rows[0]['ok'])) {
            $rows[0]['migrations_ran'] = (int) ($rows[0]['migrations_ran'] ?? 0) + count($ran);
            $rows[0]['pending_migrations'] = count($pending);
            $rows[0]['migration_error'] = $error;
            @file_put_contents($this->historyFile(), json_encode($rows, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT), LOCK_EX);
        }
        return ['ran' => $ran, 'pending' => $pending, 'error' => $error];
    }

    /** Past updates, newest first. */
    public function history(): array
    {
        $file = $this->historyFile();
        $rows = is_file($file) ? json_decode((string) file_get_contents($file), true) : [];
        return is_array($rows) ? $rows : [];
    }

    // ------------------------------------------------------------------ helpers

    /** Things the admin must do by hand after this update (vendor, migrations). */
    private function changeNotes(string $from, string $to): array
    {
        $diff = $this->git(['diff', '--name-only', $from, $to], 30);
        $names = array_filter(preg_split('/\R/', trim($diff['out'])));
        return [
            'files_changed' => count($names),
            'composer_changed' => (bool) array_intersect($names, ['composer.json', 'composer.lock']),
            'new_migrations' => count(array_filter($names, fn ($n) => str_starts_with($n, 'migrations/'))),
        ];
    }

    private function upstream(): string
    {
        $r = $this->git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], 15);
        $up = trim($r['out']);
        return $r['code'] === 0 && preg_match('#^[\w.-]+/[\w./-]+$#', $up) ? $up : 'origin/main';
    }

    /** git fetch, retried on DNS failures (a flaky resolver right after boot is common). */
    private function fetch(): string
    {
        for ($i = 1; $i <= 3; $i++) {
            $r = $this->git(['fetch', '--prune', 'origin'], 120);
            if ($r['code'] === 0) {
                return $r['out'];
            }
            if ($i < 3 && stripos($r['out'], 'Could not resolve host') !== false) {
                sleep(2);
                continue;
            }
            break;
        }
        throw new \RuntimeException('ดึงข้อมูลจาก git ไม่สำเร็จ: ' . $this->explain($r['out']));
    }

    /** git's English error → what to do about it. */
    private function explain(string $out): string
    {
        $tips = [
            'Could not resolve host' => 'เซิร์ฟเวอร์แปลงชื่อโดเมนของ git remote ไม่ได้ (DNS) หรือออกเน็ตไม่ได้',
            'could not read Username' => 'ไม่มีสิทธิ์อ่าน repo — repo ส่วนตัวต้องตั้ง deploy key / token แบบอ่านอย่างเดียวให้บัญชีที่รันเว็บ',
            'Permission denied (publickey)' => 'ไม่มีสิทธิ์อ่าน repo ผ่าน SSH — ตั้ง deploy key ให้บัญชีที่รันเว็บ',
            'Authentication failed' => 'รหัส/token สำหรับอ่าน repo ไม่ถูกต้องหรือหมดอายุ',
            'index.lock' => 'มี git อีกโปรเซสทำงานอยู่ หรือค้างจากครั้งก่อน — ถ้าแน่ใจว่าไม่มี git ทำงานอยู่ ให้ลบไฟล์ .git/index.lock',
            'Permission denied' => 'บัญชีที่รันเว็บเขียนไฟล์ของระบบไม่ได้ — ต้องให้บัญชีนั้นเป็นเจ้าของโฟลเดอร์ระบบทั้งหมดรวม .git',
            'dubious ownership' => 'เจ้าของโฟลเดอร์ระบบไม่ใช่บัญชีที่รันเว็บ',
            'timed out' => 'หมดเวลารอ (เครือข่ายช้า)',
        ];
        foreach ($tips as $needle => $tip) {
            if (stripos($out, $needle) !== false) {
                return $tip . ' (' . $this->lastLine($out) . ')';
            }
        }
        return $this->lastLine($out) ?: 'ไม่ทราบสาเหตุ';
    }

    private function lastLine(string $out): string
    {
        $lines = array_values(array_filter(array_map('trim', preg_split('/\R/', $out))));
        return mb_substr((string) end($lines), 0, 300);
    }

    private function remember(array $result, array $user): void
    {
        $rows = $this->history();
        unset($result['output']);
        array_unshift($rows, $result + [
            'at' => date('c'),
            'user' => (string) ($user['full_name'] ?? $user['username'] ?? ''),
        ]);
        @file_put_contents($this->historyFile(), json_encode(array_slice($rows, 0, self::HISTORY_KEEP), JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT), LOCK_EX);
    }

    private function historyFile(): string
    {
        return $this->root . '/storage/logs/self-update.json';
    }

    /** @return array{code:int,out:string} */
    private function git(array $args, int $timeout): array
    {
        $home = getenv('HOME');
        return $this->run(
            ['git', '-c', 'safe.directory=' . str_replace('\\', '/', $this->root), '-c', 'core.quotepath=off', ...$args],
            $timeout,
            [
                'GIT_TERMINAL_PROMPT' => '0',
                'LC_ALL' => 'C',
                'HOME' => $home !== false && $home !== '' && is_writable($home) ? $home : $this->root . '/storage/cache',
            ]
        );
    }

    /** Runs an argv array (no shell) with a time limit; stdout and stderr together. */
    private function run(array $argv, int $timeout, array $env): array
    {
        $tmp = tempnam(sys_get_temp_dir(), 'upd');
        $proc = @proc_open($argv, [0 => ['pipe', 'r'], 1 => ['file', $tmp, 'w'], 2 => ['file', $tmp, 'a']],
            $pipes, $this->root, array_merge(getenv(), $env));
        if (!is_resource($proc)) {
            @unlink($tmp);
            return ['code' => -1, 'out' => 'start failed'];
        }
        fclose($pipes[0]);
        $deadline = microtime(true) + $timeout;
        $exit = -1;
        $timedOut = false;
        while (true) {
            $st = proc_get_status($proc);
            if (!$st['running']) {
                $exit = (int) $st['exitcode'];
                break;
            }
            if (microtime(true) > $deadline) {
                $timedOut = true;
                proc_terminate($proc);
                break;
            }
            usleep(50000);
        }
        proc_close($proc);
        $out = (string) @file_get_contents($tmp);
        @unlink($tmp);
        return ['code' => $timedOut ? -1 : $exit, 'out' => $timedOut ? $out . "\ntimed out" : $out];
    }
}
