<?php
namespace ShopTill;

use WP_Application_Passwords;
use WP_Error;
use WP_REST_Request;
use WP_User;

defined( 'ABSPATH' ) || exit;

/**
 * Till login. Each signed-in device gets its own WordPress application password, so a lost
 * tablet can be revoked from the user's profile without touching their real password.
 */
final class Auth {

	const APP_ID           = '6d0c9a52-3f4e-4b0f-9a5e-5a8f2b1c7e11';
	const META_TOKENS      = '_shoptill_tokens';
	const META_PIN_HASH    = '_shoptill_pin_hash';
	const MAX_FAILURES     = 10;
	const MAX_PIN_ATTEMPTS = 10;
	const MAX_PER_IP       = 200;
	const LOCKOUT      = 15 * MINUTE_IN_SECONDS;
	const STALE        = 90 * DAY_IN_SECONDS;
	const TOKEN_TTL    = 7 * DAY_IN_SECONDS;

	/**
	 * Tracks whether PHP_AUTH_USER was populated via the X-ShopTill-Auth fallback header.
	 *
	 * @var bool
	 */
	private static $used_fallback_header = false;

	public static function init() {
		add_filter( 'determine_current_user', array( __CLASS__, 'determine_current_user' ), 5 );
		add_filter( 'rest_pre_dispatch', array( __CLASS__, 'confine_token' ), 10, 3 );
		add_action( 'wp_authenticate_application_password_errors', array( __CLASS__, 'validate_token_constraints' ), 10, 3 );
		// A password changed over a lost tablet or a cashier who left has to sign the tills out too.
		add_action( 'profile_update', array( __CLASS__, 'profile_updated' ), 10, 2 );
		add_action( 'wp_set_password', array( __CLASS__, 'password_set' ), 10, 3 );
	}

	/**
	 * Recovers Basic auth credentials on CGI/FastCGI/LiteSpeed hosts that strip Authorization.
	 *
	 * @param int|bool $user_id Current user ID resolved so far.
	 * @return int|bool
	 */
	public static function determine_current_user( $user_id ) {
		if ( $user_id || ! empty( $_SERVER['PHP_AUTH_USER'] ) || ! self::is_shoptill_rest_request() ) {
			return $user_id;
		}
		$sources = array(
			'HTTP_AUTHORIZATION'                   => false,
			'REDIRECT_HTTP_AUTHORIZATION'          => false,
			'REDIRECT_REDIRECT_HTTP_AUTHORIZATION' => false,
			'HTTP_X_SHOPTILL_AUTH'                 => true,
		);
		foreach ( $sources as $key => $is_fallback ) {
			if ( empty( $_SERVER[ $key ] ) ) {
				continue;
			}
			$raw = trim( (string) $_SERVER[ $key ] ); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- Raw Basic auth header parsed strictly below.
			if ( 0 === stripos( $raw, 'Basic ' ) ) {
				$encoded = trim( substr( $raw, 6 ) );
			} elseif ( $is_fallback ) {
				$encoded = $raw;
			} else {
				continue;
			}
			$decoded = base64_decode( $encoded, true ); // phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions.obfuscation_base64_decode
			if ( false === $decoded || false === strpos( $decoded, ':' ) ) {
				continue;
			}
			list( $user, $pass ) = explode( ':', $decoded, 2 );
			if ( '' !== $user ) {
				$_SERVER['PHP_AUTH_USER']   = $user;
				$_SERVER['PHP_AUTH_PW']     = $pass;
				self::$used_fallback_header = $is_fallback;
				break;
			}
		}
		return $user_id;
	}

	private static function is_shoptill_rest_request() {
		if ( isset( $_GET['rest_route'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			$route = ltrim( sanitize_text_field( wp_unslash( $_GET['rest_route'] ) ), '/' ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
			return 0 === strpos( $route, Rest::NS . '/' );
		}
		$uri    = isset( $_SERVER['REQUEST_URI'] ) ? sanitize_text_field( wp_unslash( $_SERVER['REQUEST_URI'] ) ) : '';
		$path   = (string) wp_parse_url( $uri, PHP_URL_PATH );
		$prefix = function_exists( 'rest_get_url_prefix' ) ? rest_get_url_prefix() : 'wp-json';
		$needle = '/' . trim( $prefix, '/' ) . '/' . Rest::NS . '/';
		return false !== strpos( $path, $needle );
	}

	/**
	 * Pre-flight diagnostic endpoint for detecting Authorization header stripping.
	 */
	public static function probe() {
		$has_auth = ! empty( $_SERVER['HTTP_AUTHORIZATION'] )
			|| ! empty( $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] )
			|| ! empty( $_SERVER['REDIRECT_REDIRECT_HTTP_AUTHORIZATION'] )
			|| ( ! self::$used_fallback_header && ! empty( $_SERVER['PHP_AUTH_USER'] ) );
		return array(
			'ok'              => true,
			'auth_header'     => $has_auth,
			'fallback_header' => ! empty( $_SERVER['HTTP_X_SHOPTILL_AUTH'] ),
			'authenticated'   => is_user_logged_in() && current_user_can( Plugin::CAP_USE ),
			'app_passwords'   => wp_is_application_passwords_available(),
			'multisite'       => is_multisite(),
		);
	}

	public static function profile_updated( $user_id, $old_user = null ) {
		$user = get_userdata( $user_id );
		if ( $user && $old_user instanceof WP_User && $user->user_pass !== $old_user->user_pass ) {
			self::revoke( $user_id );
		}
	}

	public static function password_set( $password, $user_id, $old_user = null ) {
		// WordPress saves an unchanged password again when it moves it to a stronger hash at sign-in.
		if ( $old_user instanceof WP_User && wp_check_password( $password, $old_user->user_pass ) ) {
			return;
		}
		self::revoke( $user_id );
	}

	/**
	 * A till token is only good for the till's own API, so a stolen tablet can't be used to run the site.
	 */
	public static function confine_token( $result, $server, WP_REST_Request $request ) {
		if ( null === $result && is_multisite() && self::is_till_token() ) {
			return self::multisite_error( 403 );
		}
		if ( null === $result && self::is_till_token() && 0 !== strpos( ltrim( $request->get_route(), '/' ), Rest::NS . '/' ) ) {
			return new WP_Error( 'shoptill_token_scope', __( 'POS tokens only work with the POS.', 'shoptill' ), array( 'status' => 403 ) );
		}
		return $result;
	}

	/**
	 * Blocks XML-RPC access and expired till tokens.
	 *
	 * @param WP_Error $error Authentication error object.
	 * @param WP_User  $user  WordPress user.
	 * @param array    $item  Application password item.
	 */
	public static function validate_token_constraints( WP_Error $error, $user, $item ) {
		if ( ! isset( $item['app_id'] ) || self::APP_ID !== $item['app_id'] ) {
			return;
		}
		if ( defined( 'XMLRPC_REQUEST' ) && XMLRPC_REQUEST ) {
			$error->add( 'shoptill_token_scope', __( 'POS tokens only work with the POS.', 'shoptill' ) );
			return;
		}
		$tokens = $user instanceof WP_User ? get_user_meta( $user->ID, self::META_TOKENS, true ) : array();
		if ( is_array( $tokens ) && isset( $item['uuid'], $tokens[ $item['uuid'] ]['expires_at'] ) ) {
			if ( (int) $tokens[ $item['uuid'] ]['expires_at'] < time() ) {
				$error->add( 'shoptill_token_expired', __( 'Your POS session has expired. Please sign in again.', 'shoptill' ) );
			}
		}
	}

	private static function is_till_token() {
		$uuid = rest_get_authenticated_app_password();
		if ( ! $uuid ) {
			return false;
		}
		$password = WP_Application_Passwords::get_user_application_password( get_current_user_id(), $uuid );
		return $password && self::APP_ID === $password['app_id'];
	}

	public static function login( WP_REST_Request $request ) {
		// Application passwords are network-wide. A site-local plugin cannot confine them on sites
		// where it is absent, so do not issue credentials on an unsupported network installation.
		if ( is_multisite() ) {
			return self::multisite_error( 501 );
		}
		if ( ! wp_is_application_passwords_available() ) {
			return new WP_Error(
				'shoptill_app_passwords_unavailable',
				__( 'Application passwords are turned off on this site. They need HTTPS, and no security plugin blocking them.', 'shoptill' ),
				array( 'status' => 501 )
			);
		}

		$ip      = self::client_ip();
		$account = self::resolve_account( Plugin::text( $request['username'] ) );
		// Lock only per (IP, account) so concurrent attempts on one account don't race the counter
		// while different cashiers behind a shared store NAT never contend on one global IP lock.
		return Locks::with_keys(
			array( 'login_' . md5( $ip . '|' . strtolower( $account ) ) ),
			static function () use ( $request, $ip, $account ) {
				return self::attempt( $request, $ip, $account );
			},
			__( 'Another sign-in from this device is being checked. Try again in a moment.', 'shoptill' )
		);
	}

	private static function resolve_account( $raw ) {
		$raw      = trim( $raw );
		$email    = sanitize_email( $raw );
		$by_email = is_email( $email ) ? get_user_by( 'email', $email ) : false;
		return $by_email ? $by_email->user_login : sanitize_user( $raw );
	}

	private static function multisite_error( $status ) {
		return new WP_Error( 'shoptill_multisite', __( 'ShopTill device sign-in is not supported on WordPress Multisite. Use a single-site installation and revoke any existing ShopTill application passwords before converting a site to Multisite.', 'shoptill' ), array( 'status' => $status ) );
	}

	private static function attempt( WP_REST_Request $request, $ip, $account ) {
		// Per-(IP, account) exponential backoff plus an IP ceiling, so a remote attacker cannot
		// lock out a known username on the shop's own network.
		$user_key   = 'shoptill_login_' . md5( $ip . '|' . strtolower( $account ) );
		$ip_key     = 'shoptill_login_ip_' . md5( $ip );
		$state      = get_transient( $user_key );
		$failures   = is_array( $state ) ? (int) ( $state['count'] ?? 0 ) : (int) $state;
		$until      = is_array( $state ) ? (int) ( $state['until'] ?? 0 ) : ( $failures >= self::MAX_FAILURES ? time() + self::LOCKOUT : 0 );
		$from_ip    = (int) get_transient( $ip_key );
		$max_per_ip = (int) apply_filters( 'shoptill_login_max_per_ip', self::MAX_PER_IP );

		if ( ( $failures >= self::MAX_FAILURES && time() < $until ) || $from_ip >= $max_per_ip ) {
			return new WP_Error( 'shoptill_locked', __( 'Too many failed logins. Try again in 15 minutes.', 'shoptill' ), array( 'status' => 429 ) );
		}

		// wp_authenticate() accepts application passwords during REST requests; a till token must not mint more tokens.
		add_filter( 'application_password_is_api_request', '__return_false' );
		$user = wp_authenticate( Plugin::text( $request['username'] ), Plugin::text( $request['password'] ) );
		remove_filter( 'application_password_is_api_request', '__return_false' );

		if ( is_wp_error( $user ) || ! user_can( $user, Plugin::CAP_USE ) ) {
			$next    = $failures + 1;
			$backoff = $next >= self::MAX_FAILURES
				? min( DAY_IN_SECONDS, (int) ( self::LOCKOUT * pow( 2, min( 6, $next - self::MAX_FAILURES ) ) ) )
				: self::LOCKOUT;
			set_transient(
				$user_key,
				array(
					'count' => $next,
					'until' => time() + $backoff,
				),
				$backoff
			);
			set_transient( $ip_key, $from_ip + 1, self::LOCKOUT );
			return new WP_Error( 'shoptill_bad_login', __( 'Wrong username or password.', 'shoptill' ), array( 'status' => 401 ) );
		}
		delete_transient( $user_key );
		// Cleared browser storage leaves a login behind that nothing will use again, and the list on the
		// user's profile has to stay short enough to find a lost tablet in.
		self::revoke( $user->ID, time() - self::STALE );

		$device = sanitize_text_field( Plugin::text( $request['device'] ) );
		return self::issue_token( $user, $device );
	}

	/**
	 * Issues a fresh till token and rotates out the active one for the current device.
	 */
	public static function rotate( WP_REST_Request $request ) {
		if ( is_multisite() ) {
			return self::multisite_error( 501 );
		}
		$uuid = rest_get_authenticated_app_password();
		if ( ! $uuid || ! self::is_till_token() ) {
			return new WP_Error( 'shoptill_token_required', __( 'Token rotation requires an active POS token.', 'shoptill' ), array( 'status' => 400 ) );
		}
		$user   = wp_get_current_user();
		$device = sanitize_text_field( Plugin::text( $request['device'] ) );
		if ( '' === $device ) {
			$tokens = get_user_meta( $user->ID, self::META_TOKENS, true );
			$device = is_array( $tokens ) && isset( $tokens[ $uuid ]['device'] ) ? (string) $tokens[ $uuid ]['device'] : '';
		}
		$issued = self::issue_token( $user, $device );
		if ( is_wp_error( $issued ) ) {
			return $issued;
		}
		WP_Application_Passwords::delete_application_password( $user->ID, $uuid );
		self::forget_token_meta( $user->ID, array( $uuid ) );
		return $issued;
	}

	/**
	 * Stores a 4-6 digit hashed quick-switch PIN for the authenticated POS user.
	 */
	public static function set_pin( WP_REST_Request $request ) {
		$pin = trim( Plugin::text( $request['pin'] ) );
		if ( ! preg_match( '/^\d{4,6}$/', $pin ) ) {
			return new WP_Error( 'shoptill_pin', __( 'PIN must be 4 to 6 digits.', 'shoptill' ), array( 'status' => 422 ) );
		}
		update_user_meta( get_current_user_id(), self::META_PIN_HASH, wp_hash_password( $pin ) );
		return array( 'ok' => true );
	}

	/**
	 * Switches the active till user by 4-6 digit PIN without leaking other users' PII.
	 */
	public static function pin_switch( WP_REST_Request $request ) {
		if ( is_multisite() ) {
			return self::multisite_error( 501 );
		}
		$pin = trim( Plugin::text( $request['pin'] ) );
		if ( ! preg_match( '/^\d{4,6}$/', $pin ) ) {
			return new WP_Error( 'shoptill_pin', __( 'PIN must be 4 to 6 digits.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$ip = self::client_ip();

		return Locks::with_keys(
			array( 'pin_' . md5( $ip ) ),
			static function () use ( $request, $pin, $ip ) {
				$key      = 'shoptill_pin_ip_' . md5( $ip );
				$failures = (int) get_transient( $key );
				if ( $failures >= self::MAX_PIN_ATTEMPTS ) {
					return new WP_Error( 'shoptill_locked', __( 'Too many failed PIN attempts. Try again in 15 minutes.', 'shoptill' ), array( 'status' => 429 ) );
				}

				$matched  = null;
				$target   = isset( $request['user_id'] ) ? (int) $request['user_id'] : 0;
				$staff    = $target
					? array_filter( array( get_userdata( $target ) ) )
					: get_users(
						array(
							'meta_key' => self::META_PIN_HASH, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
							'number'   => 100,
						)
					);
				foreach ( $staff as $candidate ) {
					if ( ! $candidate instanceof WP_User || ! user_can( $candidate, Plugin::CAP_USE ) ) {
						continue;
					}
					$hash = (string) get_user_meta( $candidate->ID, self::META_PIN_HASH, true );
					if ( '' !== $hash && wp_check_password( $pin, $hash, $candidate->ID ) ) {
						$matched = $candidate;
						break;
					}
				}

				if ( ! $matched ) {
					set_transient( $key, $failures + 1, self::LOCKOUT );
					return new WP_Error( 'shoptill_bad_pin', __( 'Invalid PIN.', 'shoptill' ), array( 'status' => 401 ) );
				}

				delete_transient( $key );
				$device = sanitize_text_field( Plugin::text( $request['device'] ) );
				if ( '' === $device && ! empty( $request['register_id'] ) ) {
					$device = sanitize_key( Plugin::text( $request['register_id'] ) );
				}
				return self::issue_token( $matched, $device );
			}
		);
	}

	private static function issue_token( WP_User $user, $device ) {
		$created = WP_Application_Passwords::create_new_application_password(
			$user->ID,
			array(
				'name'   => $device ? sprintf( 'ShopTill POS (%s)', $device ) : 'ShopTill POS',
				'app_id' => self::APP_ID,
			)
		);
		if ( is_wp_error( $created ) ) {
			return $created;
		}

		$now        = time();
		$ttl        = max( HOUR_IN_SECONDS, (int) apply_filters( 'shoptill_token_ttl', self::TOKEN_TTL, $user ) );
		$expires_at = $now + $ttl;
		$tokens     = get_user_meta( $user->ID, self::META_TOKENS, true );
		$tokens     = is_array( $tokens ) ? $tokens : array();
		if ( isset( $created[1]['uuid'] ) ) {
			$tokens[ $created[1]['uuid'] ] = array(
				'created_at' => $now,
				'expires_at' => $expires_at,
				'device'     => $device,
			);
			update_user_meta( $user->ID, self::META_TOKENS, $tokens );
		}

		wp_set_current_user( $user->ID );

		return array(
			'token'      => base64_encode( $user->user_login . ':' . $created[0] ), // phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions.obfuscation_base64_encode
			'created_at' => $now,
			'expires_at' => $expires_at,
			'user'       => self::user_payload( $user ),
		);
	}

	/**
	 * Deletes a user's till logins, or only those last used before $before.
	 */
	private static function revoke( $user_id, $before = PHP_INT_MAX ) {
		$removed = array();
		$tokens  = get_user_meta( $user_id, self::META_TOKENS, true );
		$tokens  = is_array( $tokens ) ? $tokens : array();
		foreach ( WP_Application_Passwords::get_user_application_passwords( $user_id ) as $password ) {
			$used    = $password['last_used'] ? $password['last_used'] : $password['created'];
			$expired = isset( $tokens[ $password['uuid'] ]['expires_at'] ) && (int) $tokens[ $password['uuid'] ]['expires_at'] < time();
			if ( self::APP_ID === $password['app_id'] && ( $used < $before || $expired ) ) {
				WP_Application_Passwords::delete_application_password( $user_id, $password['uuid'] );
				$removed[] = $password['uuid'];
			}
		}
		if ( $removed ) {
			self::forget_token_meta( $user_id, $removed );
		}
	}

	private static function forget_token_meta( $user_id, array $uuids ) {
		$tokens = get_user_meta( $user_id, self::META_TOKENS, true );
		if ( ! is_array( $tokens ) || ! $tokens ) {
			return;
		}
		foreach ( $uuids as $uuid ) {
			unset( $tokens[ $uuid ] );
		}
		if ( $tokens ) {
			update_user_meta( $user_id, self::META_TOKENS, $tokens );
		} else {
			delete_user_meta( $user_id, self::META_TOKENS );
		}
	}

	/**
	 * Deletes every till login in bounded batches. With the plugin off nothing confines them to the
	 * till's API, so they would be full application passwords.
	 */
	public static function revoke_all() {
		global $wpdb;
		$last_id = 0;
		do {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Paginated batch lookup of users with application passwords on deactivate/uninstall.
			$users = $wpdb->get_col(
				$wpdb->prepare(
					"SELECT DISTINCT user_id FROM {$wpdb->usermeta} WHERE meta_key = %s AND user_id > %d ORDER BY user_id ASC LIMIT 200",
					WP_Application_Passwords::USERMETA_KEY_APPLICATION_PASSWORDS,
					$last_id
				)
			);
			foreach ( $users as $user_id ) {
				$id = (int) $user_id;
				self::revoke( $id );
				if ( $id > $last_id ) {
					$last_id = $id;
				}
			}
		} while ( count( $users ) === 200 );

		delete_metadata( 'user', 0, self::META_TOKENS, '', true );
	}

	public static function logout() {
		$uuid = rest_get_authenticated_app_password();
		if ( $uuid ) {
			$user_id = get_current_user_id();
			WP_Application_Passwords::delete_application_password( $user_id, $uuid );
			self::forget_token_meta( $user_id, array( $uuid ) );
		}
		return array( 'ok' => true );
	}

	public static function user_payload( $user ) {
		return array(
			'id'                => $user->ID,
			'name'              => $user->display_name,
			'can_refund'        => user_can( $user, Plugin::CAP_REFUND ),
			// What edit_product maps to for a published product someone else created.
			'can_edit'          => user_can( $user, 'edit_others_products' ) && user_can( $user, 'edit_published_products' ),
			'can_manage_orders' => user_can( $user, 'edit_shop_orders' ),
			'can_edit_users'    => user_can( $user, 'edit_users' ),
		);
	}

	private static function client_ip() {
		$ip = isset( $_SERVER['REMOTE_ADDR'] ) ? sanitize_text_field( wp_unslash( $_SERVER['REMOTE_ADDR'] ) ) : '';
		return (string) apply_filters( 'shoptill_client_ip', $ip );
	}
}
