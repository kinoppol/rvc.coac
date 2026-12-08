<?php

declare(strict_types=1);

use App\Support\Db;

return new class {
    public function up(PDO $db): void
    {
        // A return the staff forgot to record: every consigned piece of a consignor goes back as
        // of an earlier day. Admin and store manager only, always with a reason.
        $perm = $db->prepare('INSERT IGNORE INTO role_permissions (role, permission_key, allowed) VALUES (?, ?, 1)');
        foreach (['admin', 'manager'] as $role) {
            $perm->execute([$role, 'return.backdate']);
        }
        if (!Db::hasColumn($db, 'return_documents', 'backdate_reason')) {
            $db->exec('ALTER TABLE return_documents ADD COLUMN backdate_reason VARCHAR(255) NULL,
                ADD COLUMN backdate_entered_at DATETIME NULL');
        }
    }

    public function down(PDO $db): void
    {
        $db->exec("DELETE FROM role_permissions WHERE permission_key = 'return.backdate'");
        if (Db::hasColumn($db, 'return_documents', 'backdate_reason')) {
            $db->exec('ALTER TABLE return_documents DROP COLUMN backdate_reason, DROP COLUMN backdate_entered_at');
        }
    }
};
