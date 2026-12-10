<?php
namespace ShopTill;

use WP_Error;

defined( 'ABSPATH' ) || exit;

/**
 * Table-backed distributed lease locks safe for multi-node DB clusters, ProxySQL, and read/write splitters.
 */
final class Locks {

	const TTL     = 30;
	const TIMEOUT = 10;

	/**
	 * Locks currently held by this PHP process, keyed by normalized lock_key => token.
	 *
	 * @var array<string, string>
	 */
	private static $held = array();

	/**
	 * @var bool
	 */
	private static $shutdown_registered = false;

	/**
	 * Acquires every key in deterministic sorted order, runs $fn, and releases the keys acquired.
	 *
	 * @param array    $keys Lock names.
	 * @param callable $fn   Callback to execute under lock.
	 * @param string   $busy Error message when another till holds a key beyond TIMEOUT.
	 * @return mixed
	 */
	public static function with_keys( array $keys, callable $fn, $busy = '' ) {
		$normalized = array();
		foreach ( $keys as $key ) {
			$key = trim( (string) $key );
			if ( '' !== $key ) {
				$normalized[] = substr( $key, 0, 128 );
			}
		}
		$normalized = array_values( array_unique( $normalized ) );
		if ( ! $normalized ) {
			return $fn();
		}
		sort( $normalized, SORT_STRING );

		// Keys already held by this request are re-entered without releasing them early.
		$to_acquire = array();
		foreach ( $normalized as $key ) {
			if ( ! isset( self::$held[ $key ] ) ) {
				$to_acquire[] = $key;
			}
		}
		if ( ! $to_acquire ) {
			return $fn();
		}

		self::register_shutdown();

		$token    = wp_generate_password( 24, false, false );
		$acquired = array();
		$deadline = microtime( true ) + self::TIMEOUT;

		foreach ( $to_acquire as $key ) {
			if ( ! self::acquire_one( $key, $token, $deadline ) ) {
				self::release_keys( $acquired, $token );
				return new WP_Error(
					'shoptill_in_progress',
					$busy ? $busy : __( 'Another till is saving this right now. Try again in a moment.', 'shoptill' ),
					array( 'status' => 409 )
				);
			}
			self::$held[ $key ] = $token;
			$acquired[]         = $key;
		}

		try {
			return $fn();
		} finally {
			self::release_keys( $acquired, $token );
		}
	}

	/**
	 * Attempts to claim one lock key until $deadline.
	 *
	 * @param string $key      Lock key.
	 * @param string $token    Unique lease token.
	 * @param float  $deadline Microtime deadline.
	 * @return bool
	 */
	private static function acquire_one( $key, $token, $deadline ) {
		global $wpdb;
		$table         = Schema::table( 'locks' );
		$schema_retried = false;

		do {
			$now     = time();
			$expires = $now + self::TTL;
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Atomic lease insert in custom locks table.
			$inserted = $wpdb->query(
				$wpdb->prepare(
					'INSERT IGNORE INTO %i (lock_key, token, expires_at) VALUES (%s, %s, %d)',
					$table,
					$key,
					$token,
					$expires
				)
			);
			if ( false === $inserted && ! $schema_retried ) {
				$schema_retried = true;
				Schema::ensure( true );
				continue;
			}
			if ( 1 === (int) $inserted ) {
				return true;
			}

			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Atomic claim of expired lease in custom locks table.
			$stolen = $wpdb->query(
				$wpdb->prepare(
					'UPDATE %i SET token = %s, expires_at = %d WHERE lock_key = %s AND expires_at < %d',
					$table,
					$token,
					$expires,
					$key,
					$now
				)
			);
			if ( 1 === (int) $stolen ) {
				return true;
			}

			if ( microtime( true ) >= $deadline ) {
				return false;
			}
			usleep( 30000 );
		} while ( true );
	}

	/**
	 * Releases the given keys only when still owned by $token.
	 *
	 * @param string[] $keys  Acquired keys.
	 * @param string   $token Lease token.
	 */
	private static function release_keys( array $keys, $token ) {
		if ( ! $keys ) {
			return;
		}
		global $wpdb;
		$table = Schema::table( 'locks' );
		foreach ( $keys as $key ) {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Releases owned lease in custom locks table.
			$wpdb->query(
				$wpdb->prepare(
					'DELETE FROM %i WHERE lock_key = %s AND token = %s',
					$table,
					$key,
					$token
				)
			);
			if ( isset( self::$held[ $key ] ) && self::$held[ $key ] === $token ) {
				unset( self::$held[ $key ] );
			}
		}
	}

	private static function register_shutdown() {
		if ( self::$shutdown_registered ) {
			return;
		}
		self::$shutdown_registered = true;
		register_shutdown_function( array( __CLASS__, 'release_all_held' ) );
	}

	/**
	 * Releases any leases left held if PHP exits early.
	 */
	public static function release_all_held() {
		if ( ! self::$held ) {
			return;
		}
		$remaining = self::$held;
		foreach ( $remaining as $key => $token ) {
			self::release_keys( array( $key ), $token );
		}
	}
}
