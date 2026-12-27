<?php

declare(strict_types=1);


return new class {
    public function up(PDO $db): void
    {
        // ใบเบิกเงิน: money claimed for purchases that were not paid from the drawer. A purchase is on
        // one active voucher at most: active_purchase_id is unique, and emptied when the voucher is cancelled.
        $db->exec(<<<SQL
            CREATE TABLE IF NOT EXISTS purchase_vouchers (
                id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                doc_no VARCHAR(32) NOT NULL,
                voucher_date DATE NOT NULL,
                payee_name VARCHAR(150) NOT NULL,
                total DECIMAL(12,2) NOT NULL,
                note VARCHAR(255) NULL,
                created_by INT UNSIGNED NOT NULL,
                created_at DATETIME NOT NULL,
                cancelled_at DATETIME NULL,
                cancelled_by INT UNSIGNED NULL,
                cancel_reason VARCHAR(255) NULL,
                UNIQUE KEY uq_purchase_voucher_no (doc_no)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        SQL);
        $db->exec(<<<SQL
            CREATE TABLE IF NOT EXISTS purchase_voucher_items (
                voucher_id INT UNSIGNED NOT NULL,
                purchase_id INT UNSIGNED NOT NULL,
                active_purchase_id INT UNSIGNED NULL,
                amount DECIMAL(12,2) NOT NULL,
                PRIMARY KEY (voucher_id, purchase_id),
                UNIQUE KEY uq_voucher_active_purchase (active_purchase_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        SQL);
    }

    public function down(PDO $db): void
    {
        $db->exec('DROP TABLE IF EXISTS purchase_voucher_items');
        $db->exec('DROP TABLE IF EXISTS purchase_vouchers');
    }
};
