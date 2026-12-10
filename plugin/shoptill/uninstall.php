<?php
/**
 * Removes ShopTill's settings, role, capabilities, till logins, custom tables and product meta flags.
 * Orders taken at the till are kept.
 */

defined( 'WP_UNINSTALL_PLUGIN' ) || exit;

require_once __DIR__ . '/includes/class-schema.php';
require_once __DIR__ . '/includes/class-plugin.php';
require_once __DIR__ . '/includes/class-auth.php';
require_once __DIR__ . '/includes/class-catalog.php';

call_user_func(
	static function () {
		global $wpdb;

		// First, so a timeout further down can't leave logins behind with nothing confining them.
		ShopTill\Auth::revoke_all();

		$wpdb->query( // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching
			$wpdb->prepare(
				"DELETE FROM {$wpdb->options} WHERE option_name LIKE %s OR option_name LIKE %s OR option_name LIKE %s",
				$wpdb->esc_like( 'shoptill_' ) . '%',
				$wpdb->esc_like( '_transient_shoptill_' ) . '%',
				$wpdb->esc_like( '_transient_timeout_shoptill_' ) . '%'
			)
		);

		delete_post_meta_by_key( ShopTill\Catalog::META_HIDDEN );
		delete_post_meta_by_key( ShopTill\Catalog::META_VARIABLE_PRICE );
		delete_metadata( 'user', 0, ShopTill\Auth::META_PIN_HASH, '', true );

		$caps = array(
			ShopTill\Plugin::CAP_USE,
			ShopTill\Plugin::CAP_REFUND,
			ShopTill\Plugin::CAP_EXEMPT,
		);

		remove_role( 'shoptill_cashier' );
		foreach ( wp_roles()->role_objects as $role ) {
			foreach ( $caps as $cap ) {
				$role->remove_cap( $cap );
			}
		}

		// Capabilities granted to one user at a time live on the user, not their role.
		foreach ( $caps as $cap ) {
			$prev_ids = array();
			do {
				$user_ids = get_users(
					array(
						'capability'   => array( $cap ),
						'role__not_in' => array( 'customer', 'subscriber' ),
						'fields'       => 'ids',
						'number'       => 200,
						'orderby'      => 'ID',
						'order'        => 'ASC',
					)
				);
				if ( ! $user_ids || $user_ids === $prev_ids ) {
					break;
				}
				$prev_ids = $user_ids;
				foreach ( $user_ids as $user_id ) {
					$user = new \WP_User( $user_id );
					$user->remove_cap( $cap );
				}
			} while ( count( $user_ids ) === 200 );
		}

		ShopTill\Schema::drop_tables();
	}
);
