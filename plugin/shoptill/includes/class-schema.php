<?php
namespace ShopTill;

defined( 'ABSPATH' ) || exit;

/**
 * Custom database tables for ShopTill concurrency, idempotency, shifts, fiscal logging, and delta sync.
 */
final class Schema {

	const DB_VERSION     = '1';
	const OPTION_VERSION = 'shoptill_db_version';

	const TABLES = array(
		'locks',
		'idempotency',
		'sequences',
		'fiscal_ledger',
		'shifts',
		'tombstones',
		'stock_log',
	);

	/**
	 * Full prefixed table name for one of ShopTill's custom tables.
	 *
	 * @param string $name Short table suffix without prefix.
	 * @return string
	 */
	public static function table( $name ) {
		global $wpdb;
		return $wpdb->prefix . 'shoptill_' . $name;
	}

	/**
	 * Creates or upgrades custom tables via dbDelta when the stored schema version differs.
	 *
	 * @param bool $force Bypass the version option check when true.
	 */
	public static function ensure( $force = false ) {
		if ( ! $force && self::DB_VERSION === (string) get_option( self::OPTION_VERSION, '' ) ) {
			return;
		}
		global $wpdb;
		require_once ABSPATH . 'wp-admin/includes/upgrade.php';

		$charset_collate = $wpdb->get_charset_collate();
		$locks           = self::table( 'locks' );
		$idempotency     = self::table( 'idempotency' );
		$sequences       = self::table( 'sequences' );
		$fiscal_ledger   = self::table( 'fiscal_ledger' );
		$shifts          = self::table( 'shifts' );
		$tombstones      = self::table( 'tombstones' );
		$stock_log       = self::table( 'stock_log' );

		$sql = "CREATE TABLE {$locks} (
			lock_key varchar(128) NOT NULL,
			token varchar(64) NOT NULL,
			expires_at int unsigned NOT NULL,
			PRIMARY KEY  (lock_key),
			KEY expires_at (expires_at)
		) {$charset_collate};
		CREATE TABLE {$idempotency} (
			id_key varchar(96) NOT NULL,
			order_id bigint unsigned DEFAULT NULL,
			status varchar(32) NOT NULL DEFAULT 'pending',
			created_at int unsigned NOT NULL,
			PRIMARY KEY  (id_key),
			KEY order_id (order_id),
			KEY created_at (created_at)
		) {$charset_collate};
		CREATE TABLE {$sequences} (
			seq_key varchar(128) NOT NULL,
			next_val bigint unsigned NOT NULL DEFAULT 1,
			updated_at int unsigned NOT NULL,
			PRIMARY KEY  (seq_key)
		) {$charset_collate};
		CREATE TABLE {$fiscal_ledger} (
			id bigint unsigned NOT NULL AUTO_INCREMENT,
			outlet_id varchar(64) NOT NULL DEFAULT '',
			register_id varchar(64) NOT NULL DEFAULT '',
			doc_type varchar(32) NOT NULL,
			seq_no bigint unsigned NOT NULL DEFAULT 0,
			doc_number varchar(64) NOT NULL DEFAULT '',
			order_id bigint unsigned NOT NULL DEFAULT 0,
			refund_id bigint unsigned DEFAULT NULL,
			parent_ledger_id bigint unsigned DEFAULT NULL,
			currency char(3) NOT NULL DEFAULT '',
			gross_total decimal(19,6) NOT NULL DEFAULT 0.000000,
			tax_total decimal(19,6) NOT NULL DEFAULT 0.000000,
			tax_breakdown_json longtext NOT NULL,
			payload_json longtext NOT NULL,
			prev_hash char(64) NOT NULL DEFAULT '',
			entry_hash char(64) NOT NULL DEFAULT '',
			fiscal_status varchar(32) NOT NULL DEFAULT 'unsigned',
			adapter_id varchar(64) NOT NULL DEFAULT '',
			adapter_meta_json longtext NOT NULL,
			cashier_id bigint unsigned NOT NULL DEFAULT 0,
			created_at_utc datetime NOT NULL,
			offline_at_utc datetime DEFAULT NULL,
			PRIMARY KEY  (id),
			KEY order_id (order_id),
			KEY register_doc (register_id, doc_type, seq_no)
		) {$charset_collate};
		CREATE TABLE {$shifts} (
			id bigint unsigned NOT NULL AUTO_INCREMENT,
			register_id varchar(64) NOT NULL,
			opened_by bigint unsigned NOT NULL,
			opened_at int unsigned NOT NULL,
			opening_float decimal(19,6) NOT NULL DEFAULT 0.000000,
			status varchar(16) NOT NULL DEFAULT 'open',
			closed_by bigint unsigned DEFAULT NULL,
			closed_at int unsigned DEFAULT NULL,
			expected_cash decimal(19,6) DEFAULT NULL,
			counted_cash decimal(19,6) DEFAULT NULL,
			variance decimal(19,6) DEFAULT NULL,
			variance_note text DEFAULT NULL,
			denominations_json longtext DEFAULT NULL,
			PRIMARY KEY  (id),
			KEY register_status (register_id, status),
			KEY opened_at (opened_at)
		) {$charset_collate};
		CREATE TABLE {$tombstones} (
			seq bigint unsigned NOT NULL AUTO_INCREMENT,
			product_id bigint unsigned NOT NULL,
			deleted_at int unsigned NOT NULL,
			PRIMARY KEY  (seq),
			KEY product_id (product_id),
			KEY deleted_at (deleted_at)
		) {$charset_collate};
		CREATE TABLE {$stock_log} (
			seq bigint unsigned NOT NULL AUTO_INCREMENT,
			product_id bigint unsigned NOT NULL,
			stock_quantity decimal(19,4) DEFAULT NULL,
			stock_status varchar(32) NOT NULL DEFAULT '',
			updated_at int unsigned NOT NULL,
			PRIMARY KEY  (seq),
			KEY product_id (product_id),
			KEY updated_at (updated_at)
		) {$charset_collate};";

		dbDelta( $sql );
		update_option( self::OPTION_VERSION, self::DB_VERSION, true );
	}

	/**
	 * Allocates the next monotonic integer for a named sequence key. Caller must hold an exclusive lock.
	 *
	 * @param string $seq_key Sequence key (max 128 chars).
	 * @return int
	 */
	public static function allocate_sequence_val( $seq_key ) {
		global $wpdb;
		$table   = self::table( 'sequences' );
		$seq_key = substr( sanitize_key( (string) $seq_key ), 0, 128 );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Reads current monotonic sequence number under lock.
		$current = (int) $wpdb->get_var( $wpdb->prepare( 'SELECT next_val FROM %i WHERE seq_key = %s', $table, $seq_key ) );
		$num     = $current > 0 ? $current : 1;
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Advances monotonic sequence number under lock.
		$wpdb->query(
			$wpdb->prepare(
				'INSERT INTO %i (seq_key, next_val, updated_at) VALUES (%s, %d, %d) ON DUPLICATE KEY UPDATE next_val = VALUES(next_val), updated_at = VALUES(updated_at)',
				$table,
				$seq_key,
				$num + 1,
				time()
			)
		);
		return $num;
	}

	/**
	 * Drops all ShopTill custom tables on plugin uninstall.
	 */
	public static function drop_tables() {
		global $wpdb;
		foreach ( self::TABLES as $suffix ) {
			$table = self::table( $suffix );
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching, WordPress.DB.DirectDatabaseQuery.SchemaChange -- Drops ShopTill custom table on uninstall.
			$wpdb->query( $wpdb->prepare( 'DROP TABLE IF EXISTS %i', $table ) );
		}
	}
}
