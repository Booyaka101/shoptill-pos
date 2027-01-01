<?php
namespace ShopTill;

use Automattic\WooCommerce\Utilities\OrderUtil;
use WC_Order;
use WC_Order_Refund;
use WP_Error;
use WP_REST_Request;
use WP_REST_Server;

defined( 'ABSPATH' ) || exit;

final class Rest {

	const NS = 'shoptill/v1';

	// Receipts a till may email in an hour, so a stolen token can't send the shop's mail to anyone.
	const MAIL_PER_USER  = 60;
	const MAIL_PER_ORDER = 5;

	const ADDRESS_FIELDS = array( 'address_1', 'address_2', 'city', 'postcode', 'state', 'country' );

	public static function init() {
		add_action( 'rest_api_init', array( __CLASS__, 'register_routes' ) );
		add_filter( 'rest_post_dispatch', array( __CLASS__, 'no_cache_headers' ), 10, 3 );
	}

	/**
	 * Marks every ShopTill REST response uncacheable by proxies, CDNs, and page caches.
	 *
	 * @param \WP_HTTP_Response $response Response object.
	 * @param \WP_REST_Server   $server   REST server.
	 * @param WP_REST_Request   $request  REST request.
	 * @return \WP_HTTP_Response
	 */
	public static function no_cache_headers( $response, $server, WP_REST_Request $request ) {
		if ( 0 === strpos( ltrim( $request->get_route(), '/' ), self::NS . '/' ) ) {
			foreach ( Plugin::no_cache_headers() as $header => $value ) {
				$response->header( $header, $value );
			}
		}
		return $response;
	}

	public static function register_routes() {
		$can_use    = static function () {
			return current_user_can( Plugin::CAP_USE );
		};
		$can_refund = static function () {
			return current_user_can( Plugin::CAP_REFUND );
		};
		$can_fiscal = static function () {
			return current_user_can( 'manage_woocommerce' ) || current_user_can( 'edit_shop_orders' );
		};

		$routes = array(
			'/auth/login'                   => array( WP_REST_Server::CREATABLE, array( Auth::class, 'login' ), '__return_true' ),
			'/auth/probe'                   => array( WP_REST_Server::READABLE, array( Auth::class, 'probe' ), '__return_true' ),
			'/auth/rotate'                  => array( WP_REST_Server::CREATABLE, array( Auth::class, 'rotate' ), $can_use ),
			'/auth/pin'                     => array( WP_REST_Server::CREATABLE, array( Auth::class, 'set_pin' ), $can_use ),
			'/auth/pin-switch'              => array( WP_REST_Server::CREATABLE, array( Auth::class, 'pin_switch' ), $can_use ),
			'/auth/logout'                  => array( WP_REST_Server::CREATABLE, array( Auth::class, 'logout' ), $can_use ),
			'/bootstrap'                    => array( WP_REST_Server::READABLE, array( __CLASS__, 'bootstrap' ), $can_use ),
			'/products'                     => array(
				array( WP_REST_Server::READABLE, array( __CLASS__, 'products' ), $can_use ),
				array(
					WP_REST_Server::CREATABLE,
					array( __CLASS__, 'create_product' ),
					static function () {
						return current_user_can( Plugin::CAP_USE ) && current_user_can( 'edit_products' ) && current_user_can( 'publish_products' );
					},
				),
			),
			'/products/ids'                 => array( WP_REST_Server::READABLE, array( Catalog::class, 'product_ids' ), $can_use ),
			'/products/(?P<id>\d+)'         => array(
				WP_REST_Server::CREATABLE,
				array( __CLASS__, 'update_product' ),
				static function ( WP_REST_Request $request ) {
					// Variations don't map edit_product to the stricter caps, so their parent is checked.
					$product = wc_get_product( (int) $request['id'] );
					$id      = $product && $product->get_parent_id() ? $product->get_parent_id() : (int) $request['id'];
					return current_user_can( Plugin::CAP_USE ) && current_user_can( 'edit_product', $id );
				},
			),
			'/stock'                        => array( WP_REST_Server::READABLE, array( __CLASS__, 'stock' ), $can_use ),
			'/catalog/tombstones'           => array( WP_REST_Server::READABLE, array( __CLASS__, 'tombstones' ), $can_use ),
			'/customers'                    => array(
				array( WP_REST_Server::READABLE, array( __CLASS__, 'customers' ), $can_use ),
				array( WP_REST_Server::CREATABLE, array( __CLASS__, 'create_customer' ), $can_use ),
			),
			'/customers/(?P<id>\d+)'        => array(
				array( WP_REST_Server::READABLE, array( __CLASS__, 'customer_profile' ), $can_use ),
				array( WP_REST_Server::CREATABLE, array( __CLASS__, 'update_customer' ), $can_use ),
			),
			'/orders/preview'               => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'preview_order' ), $can_use ),
			'/orders/pack-counts'           => array( WP_REST_Server::READABLE, array( __CLASS__, 'pack_counts' ), $can_use ),
			'/orders'                       => array(
				array( WP_REST_Server::READABLE, array( __CLASS__, 'orders' ), $can_use ),
				array( WP_REST_Server::CREATABLE, array( __CLASS__, 'create_order' ), $can_use ),
			),
			'/orders/(?P<id>\d+)'           => array( WP_REST_Server::READABLE, array( __CLASS__, 'order' ), $can_use ),
			'/orders/(?P<id>\d+)/refund'    => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'refund_order' ), $can_refund ),
			'/orders/(?P<id>\d+)/exchange'  => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'exchange_order' ), $can_refund ),
			'/orders/(?P<id>\d+)/reprint'   => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'reprint_order' ), $can_use ),
			'/orders/(?P<id>\d+)/email'     => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'email_receipt' ), $can_use ),
			'/orders/(?P<id>\d+)/pay'       => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'pay_order' ), $can_use ),
			// A cashier only finds till sales, and of those only one handed over later can change status.
			'/orders/(?P<id>\d+)/status'    => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'order_status' ), $can_use ),
			'/orders/(?P<id>\d+)/note'      => array( WP_REST_Server::CREATABLE, array( __CLASS__, 'order_note' ), $can_use ),
			'/fiscal/ledger'                => array( WP_REST_Server::READABLE, array( Fiscal::class, 'ledger' ), $can_fiscal ),
			'/fiscal/verify'                => array( WP_REST_Server::READABLE, array( Fiscal::class, 'verify' ), $can_fiscal ),
			'/payments/adapters'            => array( WP_REST_Server::READABLE, array( Payments::class, 'list_adapters' ), $can_use ),
			'/payments/intents'             => array( WP_REST_Server::CREATABLE, array( Payments::class, 'create_intent' ), $can_use ),
			'/payments/intents/(?P<id>[a-zA-Z0-9_-]+)'        => array( WP_REST_Server::READABLE, array( Payments::class, 'get_intent' ), $can_use ),
			'/payments/intents/(?P<id>[a-zA-Z0-9_-]+)/cancel' => array( WP_REST_Server::CREATABLE, array( Payments::class, 'cancel_intent' ), $can_use ),
			'/payments/token'               => array( WP_REST_Server::CREATABLE, array( Payments::class, 'connection_token' ), $can_use ),
			'/payments/webhook/(?P<adapter_id>[a-zA-Z0-9_-]+)' => array( WP_REST_Server::CREATABLE, array( Payments::class, 'webhook' ), '__return_true' ),
			'/reports/summary'              => array( WP_REST_Server::READABLE, array( Reports::class, 'summary' ), $can_use ),
			'/reports/close'                => array( WP_REST_Server::CREATABLE, array( Reports::class, 'close' ), $can_use ),
			'/reports/cash'                 => array( WP_REST_Server::CREATABLE, array( Reports::class, 'move_cash' ), $can_use ),
			'/shifts/current'               => array( WP_REST_Server::READABLE, array( Shifts::class, 'current' ), $can_use ),
			'/shifts/open'                  => array( WP_REST_Server::CREATABLE, array( Shifts::class, 'open' ), $can_use ),
			'/shifts/(?P<id>\d+)/cash-move' => array( WP_REST_Server::CREATABLE, array( Shifts::class, 'cash_move' ), $can_use ),
			'/shifts/(?P<id>\d+)/close'     => array( WP_REST_Server::CREATABLE, array( Shifts::class, 'close' ), $can_use ),
			'/shifts'                       => array( WP_REST_Server::READABLE, array( Shifts::class, 'list_shifts' ), $can_use ),
		);

		foreach ( $routes as $path => $handlers ) {
			$handlers = is_array( $handlers[0] ) ? $handlers : array( $handlers );
			register_rest_route(
				self::NS,
				$path,
				array_map(
					static function ( $h ) {
						return array(
							'methods'             => $h[0],
							'callback'            => $h[1],
							'permission_callback' => $h[2],
						);
					},
					$handlers
				)
			);
		}
	}

	public static function bootstrap() {
		$decode = static function ( $value ) {
			return html_entity_decode( (string) $value, ENT_QUOTES | ENT_HTML5, 'UTF-8' );
		};
		$countries          = array_map( $decode, WC()->countries->get_allowed_countries() );
		$shipping_countries = array_keys( WC()->countries->get_shipping_countries() );
		$country_codes      = array_unique( array_merge( array_keys( $countries ), $shipping_countries ) );
		$all_states         = WC()->countries->get_states();
		$states             = array();
		foreach ( $country_codes as $code ) {
			if ( ! empty( $all_states[ $code ] ) && is_array( $all_states[ $code ] ) ) {
				$states[ $code ] = array_map( $decode, $all_states[ $code ] );
			}
		}
		$may_price = current_user_can( 'edit_products' ) || Settings::flag( 'cashier_prices' );
		$locale    = determine_locale();

		return array(
			'user'              => Auth::user_payload( wp_get_current_user() ),
			'store'             => Settings::receipt(),
			'registers'         => Settings::registers(),
			'payment_methods'   => Settings::payment_methods(),
			'allow_oversell'    => Settings::flag( 'allow_oversell', 'yes' ),
			'pay_later'         => Settings::flag( 'pay_later' ),
			'may_change_prices' => $may_price,
			'caps'              => array(
				'exempt_tax'    => Orders::may_exempt_tax( get_current_user_id() ),
				'custom_items'  => $may_price || Settings::flag( 'cashier_custom_items', 'yes' ),
				'change_prices' => $may_price,
			),
			'tips'              => Settings::flag( 'tips' ),
			'cash_rounding'     => Settings::cash_rounding(),
			'destination_tax'   => Settings::flag( 'destination_tax' ),
			'default_low_stock' => (float) get_option( 'woocommerce_notify_low_stock_amount', 2 ),
			'active_shift'      => Shifts::current_for_request(),
			'tax'               => Catalog::tax_config(),
			'countries'         => $countries,
			'states'            => $states,
			'country_locale'    => WC()->countries->get_country_locale(),
			'address_formats'   => WC()->countries->get_address_formats(),
			'ship_countries'    => $shipping_countries,
			'base_country'      => WC()->countries->get_base_country(),
			'categories'        => Catalog::categories(),
			'currency'          => array(
				'code'               => Orders::base_currency(),
				'symbol'             => $decode( get_woocommerce_currency_symbol( Orders::base_currency() ) ),
				'position'           => get_option( 'woocommerce_currency_pos', 'left' ),
				'decimals'           => wc_get_price_decimals(),
				'decimal_separator'  => $decode( wc_get_price_decimal_separator() ),
				'thousand_separator' => $decode( wc_get_price_thousand_separator() ),
			),
			'locale'            => $locale,
			'bcp47'             => str_replace( '_', '-', $locale ),
			'rtl'               => is_rtl(),
			'i18n'              => I18n::pwa_messages(),
			'server_time'       => time(),
			'version'           => SHOPTILL_VERSION,
			'utc_offset'        => wp_timezone()->getOffset( new \DateTime() ),
			'timezone'          => wp_timezone()->getName(),
			// Whether a cost-of-goods plugin is active, so the till knows to offer costs to staff.
			'cogs'              => Costs::active(),
		);
	}

	public static function products( WP_REST_Request $request ) {
		$page           = max( 1, (int) $request['page'] );
		$per_page       = min( 500, max( 1, (int) ( $request['per_page'] ? $request['per_page'] : 100 ) ) );
		$modified_after = $request['modified_after'] ? (int) $request['modified_after'] : null;
		$after          = null === $request['after'] ? null : max( 0, (int) $request['after'] );
		return Catalog::products( $page, $per_page, $modified_after, $after );
	}

	public static function create_product( WP_REST_Request $request ) {
		$created = Catalog::create( (array) $request->get_json_params() );
		return is_wp_error( $created ) ? $created : new \WP_REST_Response( $created, 201 );
	}

	public static function stock( WP_REST_Request $request ) {
		if ( null === $request['since'] ) {
			return Catalog::stock();
		}
		$since = max( 0, (int) $request['since'] );
		$data  = Catalog::stock_delta( $since );
		return self::with_etag( $request, $data, '"shoptill-stock-' . $data['seq'] . '-' . $since . '"' );
	}

	public static function tombstones( WP_REST_Request $request ) {
		$since = max( 0, (int) $request['since'] );
		$data  = Catalog::tombstones( $since );
		return self::with_etag( $request, $data, '"shoptill-tomb-' . $data['seq'] . '-' . $since . '"' );
	}

	private static function with_etag( WP_REST_Request $request, array $data, $etag ) {
		$if_none_match = trim( (string) $request->get_header( 'if_none_match' ) );
		if ( '' !== $if_none_match && ( $if_none_match === $etag || $if_none_match === trim( $etag, '"' ) ) ) {
			$res = new \WP_REST_Response( null, 304 );
			$res->header( 'ETag', $etag );
			return $res;
		}
		$res = new \WP_REST_Response( $data, 200 );
		$res->header( 'ETag', $etag );
		return $res;
	}

	public static function update_product( WP_REST_Request $request ) {
		$product = wc_get_product( (int) $request['id'] );
		if ( ! $product || ! $product->is_type( array( 'simple', 'variation' ) ) || ! Catalog::is_sellable( $product ) ) {
			return new WP_Error( 'shoptill_product', __( 'Product not found.', 'shoptill' ), array( 'status' => 404 ) );
		}
		return Catalog::update( $product, (array) $request->get_json_params() );
	}

	public static function customers( WP_REST_Request $request ) {
		$search = trim( Plugin::text( $request['search'] ) );
		$len    = mb_strlen( $search, 'UTF-8' );
		if ( $len < 1 || ( $len < 2 && ! preg_match( '/[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}\p{Arabic}\p{Thai}\p{Devanagari}]/u', $search ) ) ) {
			return array();
		}
		$only_customers = static function ( array $user_ids ) {
			$user_ids = array_values( array_unique( array_filter( array_map( 'intval', $user_ids ) ) ) );
			if ( $user_ids && function_exists( 'cache_users' ) ) {
				cache_users( $user_ids );
			}
			return array_values(
				array_filter(
					$user_ids,
					static function ( $id ) {
						return self::only_customer( get_userdata( $id ) );
					}
				)
			);
		};

		global $wpdb;
		$ids          = array();
		$lookup_table = $wpdb->prefix . 'wc_customer_lookup';
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Checks whether WooCommerce Analytics customer lookup table exists.
		if ( $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $lookup_table ) ) === $lookup_table ) {
			$like = '%' . $wpdb->esc_like( $search ) . '%';
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Fast indexed lookup against wc_customer_lookup before meta scan fallback.
			$lookup_ids = $wpdb->get_col(
				$wpdb->prepare(
					"SELECT DISTINCT user_id FROM %i WHERE user_id > 0 AND (email LIKE %s OR first_name LIKE %s OR last_name LIKE %s OR CONCAT(first_name, ' ', last_name) LIKE %s) ORDER BY last_name ASC, first_name ASC LIMIT 40",
					$lookup_table,
					$like,
					$like,
					$like,
					$like
				)
			);
			$ids        = array_slice( $only_customers( $lookup_ids ), 0, 20 );
		}

		$scope = array( 'role__in' => self::customer_roles() );
		if ( count( $ids ) < 20 ) {
			$query = new \WP_User_Query(
				$scope + array(
					'search'         => '*' . $search . '*',
					'search_columns' => array( 'user_login', 'user_email', 'display_name' ),
					'number'         => 20,
					'fields'         => 'ID',
				)
			);
			$ids   = array_slice( array_unique( array_merge( $ids, $only_customers( $query->get_results() ) ) ), 0, 20 );
		}

		// Names, company, and phone numbers live in user meta, which WP_User_Query search does not cover.
		if ( count( $ids ) < 20 ) {
			$meta = array( 'relation' => 'OR' );
			foreach ( preg_match( '/\d{3,}/', $search ) ? array( 'billing_phone' ) : array( 'first_name', 'last_name', 'billing_company' ) as $key ) {
				$meta[] = array(
					'key'     => $key,
					'value'   => $search,
					'compare' => 'LIKE',
				);
			}
			$words = preg_split( '/\s+/', $search, 2 );
			if ( 2 === count( $words ) ) {
				$meta[] = array(
					array(
						'key'     => 'first_name',
						'value'   => $words[0],
						'compare' => 'LIKE',
					),
					array(
						'key'     => 'last_name',
						'value'   => $words[1],
						'compare' => 'LIKE',
					),
				);
			}
			$by_meta = $only_customers(
				get_users(
					$scope + array(
						'meta_query' => $meta, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_query
						'number'     => 20,
						'fields'     => 'ID',
					)
				)
			);
			$ids     = array_slice( array_unique( array_merge( $ids, $by_meta ) ), 0, 20 );
		}

		if ( $ids && function_exists( 'cache_users' ) ) {
			cache_users( $ids );
		}
		return array_values( array_map( array( __CLASS__, 'customer' ), $ids ) );
	}

	public static function create_customer( WP_REST_Request $request ) {
		$fields = self::customer_input( $request );
		if ( is_wp_error( $fields ) ) {
			return $fields;
		}
		$email = $fields['email'] ?? '';
		if ( ! is_email( $email ) ) {
			return new WP_Error( 'shoptill_email', __( 'A valid email address is required.', 'shoptill' ), array( 'status' => 422 ) );
		}
		// WordPress checks the email is free and then inserts, so two tills adding one walk-in would make two accounts.
		return Orders::locked(
			self::email_lock( $email ),
			function () use ( $email, $fields ) {
				$existing = get_user_by( 'email', $email );
				if ( $existing ) {
					return new WP_Error( 'shoptill_customer_exists', __( 'An account with that email address already exists.', 'shoptill' ), array( 'status' => 409 ) );
				}

				$first    = $fields['first_name'] ?? '';
				$last     = $fields['last_name'] ?? '';
				$customer = new \WC_Customer();
				$customer->set_username( wc_create_new_customer_username( $email, array( 'first_name' => $first, 'last_name' => $last ) ) );
				$customer->set_password( wp_generate_password() );
				// Left on for the rest of the request, since the shop may send its emails at shutdown.
				add_filter( 'woocommerce_email_enabled_customer_new_account', '__return_false' );
				return self::save_customer( $customer, $fields );
			}
		);
	}

	public static function customer_profile( WP_REST_Request $request ) {
		$id = (int) $request['id'];
		if ( ! self::only_customer( get_userdata( $id ) ) ) {
			return new WP_Error( 'shoptill_customer', __( 'Customer not found.', 'shoptill' ), array( 'status' => 404 ) );
		}
		$customer = new \WC_Customer( $id );
		return self::customer( $id ) + array(
			'order_count' => (int) $customer->get_order_count(),
			'total_spent' => (float) $customer->get_total_spent(),
		);
	}

	public static function update_customer( WP_REST_Request $request ) {
		$id   = (int) $request['id'];
		$user = get_userdata( $id );
		if ( ! self::only_customer( $user ) ) {
			return new WP_Error( 'shoptill_customer', __( 'Customer not found.', 'shoptill' ), array( 'status' => 404 ) );
		}
		if ( ! current_user_can( 'edit_user', $id ) && ! apply_filters( 'shoptill_cashier_edit_customers', false, $id ) ) {
			return new WP_Error( 'shoptill_customer_forbidden', __( 'Only staff who can edit users can edit customer details.', 'shoptill' ), array( 'status' => 403 ) );
		}
		$fields = self::customer_input( $request );
		if ( is_wp_error( $fields ) ) {
			return $fields;
		}
		$save = function () use ( $request, $id, $fields ) {
			$saved = self::save_customer( new \WC_Customer( $id ), $fields );
			return is_wp_error( $saved ) ? $saved : self::customer_profile( $request );
		};
		if ( ! isset( $fields['email'] ) || 0 === strcasecmp( $fields['email'], $user->user_email ) ) {
			unset( $fields['email'] );
			return $save();
		}
		if ( ! is_email( $fields['email'] ) ) {
			return new WP_Error( 'shoptill_email', __( 'That email address is not valid.', 'shoptill' ), array( 'status' => 422 ) );
		}
		// Password resets go to the account's email, so moving it is moving the account.
		if ( ! current_user_can( 'edit_user', $id ) ) {
			return new WP_Error( 'shoptill_email', __( "Only staff who can edit users can change a customer's email.", 'shoptill' ), array( 'status' => 403 ) );
		}
		return Orders::locked(
			self::email_lock( $fields['email'] ),
			function () use ( $fields, $save ) {
				if ( get_user_by( 'email', $fields['email'] ) ) {
					return new WP_Error( 'shoptill_email', __( 'Another account already uses that email address.', 'shoptill' ), array( 'status' => 409 ) );
				}
				return $save();
			}
		);
	}

	private static function email_lock( $email ) {
		return 'shoptill_customer_' . md5( strtolower( $email ) );
	}

	public static function tax_id_meta_key() {
		$key = apply_filters( 'shoptill_customer_tax_id_meta_key', '_billing_vat_number' );
		return (string) apply_filters( 'shoptill_customer_tax_id_meta', $key );
	}

	/**
	 * The customer details a request sets, cleaned. A field left out of the request is left as it is.
	 */
	private static function customer_input( WP_REST_Request $request ) {
		$fields = array();
		foreach ( array( 'email', 'first_name', 'last_name', 'phone', 'company', 'tax_id' ) as $key ) {
			if ( null !== $request[ $key ] ) {
				$fields[ $key ] = sanitize_text_field( Plugin::text( $request[ $key ] ) );
			}
		}
		if ( isset( $fields['email'] ) ) {
			$fields['email'] = sanitize_email( $fields['email'] );
		}
		if ( isset( $fields['phone'] ) ) {
			$fields['phone'] = wc_sanitize_phone_number( $fields['phone'] );
		}
		if ( null !== $request['is_vat_exempt'] ) {
			$can_exempt = current_user_can( 'edit_users' ) || Orders::may_exempt_tax( get_current_user_id() ) || (bool) apply_filters( 'shoptill_cashier_set_tax_exempt', false );
			if ( ! $can_exempt ) {
				return new WP_Error( 'shoptill_exempt_forbidden', __( 'Only staff may change customer tax-exempt status.', 'shoptill' ), array( 'status' => 403 ) );
			}
			$fields['is_vat_exempt'] = rest_sanitize_boolean( $request['is_vat_exempt'] );
		}
		if ( is_array( $request['address'] ) ) {
			$fields['address'] = self::address_input( $request['address'] );
			if ( '' !== $fields['address']['country'] && ! isset( WC()->countries->get_allowed_countries()[ $fields['address']['country'] ] ) ) {
				return new WP_Error( 'shoptill_country', __( "The shop doesn't sell to that country.", 'shoptill' ), array( 'status' => 422 ) );
			}
		}
		return $fields;
	}

	/**
	 * An address from the till, with every field present.
	 */
	public static function address_input( array $address ) {
		$clean = array();
		foreach ( self::ADDRESS_FIELDS as $key ) {
			$clean[ $key ] = sanitize_text_field( Plugin::text( $address[ $key ] ?? '' ) );
		}
		$clean['country'] = strtoupper( $clean['country'] );
		if ( '' !== $clean['postcode'] && '' !== $clean['country'] ) {
			$clean['postcode'] = wc_format_postcode( $clean['postcode'], $clean['country'] );
		}
		return $clean;
	}

	private static function save_customer( \WC_Customer $customer, array $fields ) {
		$made = array( trim( $customer->get_first_name() . ' ' . $customer->get_last_name() ), $customer->get_email() );
		foreach ( array( 'first_name', 'last_name' ) as $key ) {
			if ( isset( $fields[ $key ] ) ) {
				$customer->{"set_$key"}( $fields[ $key ] );
				$customer->{"set_billing_$key"}( $fields[ $key ] );
			}
		}
		if ( isset( $fields['email'] ) ) {
			$customer->set_email( $fields['email'] );
			$customer->set_billing_email( $fields['email'] );
		}
		if ( isset( $fields['phone'] ) ) {
			$customer->set_billing_phone( $fields['phone'] );
		}
		if ( isset( $fields['company'] ) ) {
			$customer->set_billing_company( $fields['company'] );
		}
		if ( isset( $fields['tax_id'] ) ) {
			$customer->update_meta_data( self::tax_id_meta_key(), $fields['tax_id'] );
		}
		if ( array_key_exists( 'is_vat_exempt', $fields ) ) {
			$customer->update_meta_data( 'is_vat_exempt', $fields['is_vat_exempt'] ? 'yes' : 'no' );
			$customer->set_is_vat_exempt( (bool) $fields['is_vat_exempt'] );
		}
		foreach ( $fields['address'] ?? array() as $key => $value ) {
			$customer->{"set_billing_$key"}( $value );
		}
		// Only a display name the till made, so one the customer chose is kept.
		if ( ! $customer->get_id() || in_array( $customer->get_display_name(), $made, true ) ) {
			$name = trim( $customer->get_first_name() . ' ' . $customer->get_last_name() );
			$customer->set_display_name( $name ? $name : $customer->get_email() );
		}
		try {
			$customer->save();
		} catch ( \WC_Data_Exception $e ) {
			return new WP_Error( 'shoptill_customer', $e->getMessage(), array( 'status' => 409 ) );
		}
		return self::customer( $customer->get_id() );
	}

	private static function customer_roles() {
		return apply_filters( 'shoptill_customer_roles', array( 'customer', 'subscriber' ) );
	}

	/**
	 * An account with no role but a customer's, so the till never shows or edits a colleague's details.
	 */
	public static function only_customer( $user ) {
		return $user && $user->roles && ! array_diff( (array) $user->roles, self::customer_roles() );
	}

	/**
	 * Only pure customer accounts are exposed or attached to POS orders.
	 */
	public static function is_customer( $user_id ) {
		return self::only_customer( get_userdata( $user_id ) );
	}

	/**
	 * Cashiers work with till sales only. Staff who can manage WooCommerce orders see every order.
	 */
	private static function can_see( WC_Order $order ) {
		// A trashed order is on its way out, and the reports no longer count it.
		return ! $order->has_status( 'trash' ) && ( Plugin::is_pos_order( $order ) || current_user_can( 'edit_shop_orders' ) );
	}

	private static function find_order( $id ) {
		$order = wc_get_order( (int) $id );
		if ( ! $order instanceof WC_Order || ! self::can_see( $order ) ) {
			return new WP_Error( 'shoptill_not_found', __( 'Order not found.', 'shoptill' ), array( 'status' => 404 ) );
		}
		return $order;
	}

	private static function customer( $id ) {
		$c = new \WC_Customer( $id );
		return array(
			'id'            => $c->get_id(),
			'first_name'    => $c->get_first_name() ? $c->get_first_name() : $c->get_billing_first_name(),
			'last_name'     => $c->get_last_name() ? $c->get_last_name() : $c->get_billing_last_name(),
			'company'       => $c->get_billing_company(),
			'email'         => $c->get_email(),
			'phone'         => $c->get_billing_phone(),
			'tax_id'        => (string) $c->get_meta( self::tax_id_meta_key() ),
			'is_vat_exempt' => Orders::is_customer_vat_exempt( $c ),
			'address'       => array_combine(
				self::ADDRESS_FIELDS,
				array_map(
					static function ( $key ) use ( $c ) {
						return $c->{"get_billing_$key"}();
					},
					self::ADDRESS_FIELDS
				)
			),
		);
	}

	public static function preview_order( WP_REST_Request $request ) {
		return Orders::preview( (array) $request->get_json_params() );
	}

	/**
	 * Lightweight processing order counts for web pack-queue and POS collect/deliver orders.
	 */
	public static function pack_counts() {
		$hpos           = OrderUtil::custom_orders_table_usage_is_enabled();
		$base           = array(
			'limit'    => 1,
			'paginate' => true,
			'status'   => array( 'processing' ),
			'type'     => 'shop_order',
			'orderby'  => 'ID',
			'order'    => 'DESC',
		);
		$web            = 0;
		$newest_web_id  = null;
		$newest_web_num = null;
		if ( current_user_can( 'edit_shop_orders' ) ) {
			$web_spec = self::source_query_args( 'web', $hpos );
			$web_res  = self::run_wc_order_query( $base + $web_spec['args'], $web_spec['meta'] );
			$web      = (int) $web_res->total;
			if ( ! empty( $web_res->orders[0] ) && $web_res->orders[0] instanceof WC_Order ) {
				$newest_web_id  = $web_res->orders[0]->get_id();
				$newest_web_num = $web_res->orders[0]->get_order_number();
			}
		}
		$later_spec = self::source_query_args( 'later', $hpos );
		$later_res  = self::run_wc_order_query( $base + $later_spec['args'], $later_spec['meta'] );
		$out        = array(
			'web'   => $web,
			'later' => (int) $later_res->total,
		);
		if ( null !== $newest_web_id ) {
			$out['newest_web_id']     = $newest_web_id;
			$out['newest_web_number'] = $newest_web_num;
		}
		return $out;
	}

	private static function source_query_args( $source, $hpos ) {
		$args    = array();
		$meta    = array();
		$later   = 'later' === $source;
		$not_pos = null;
		if ( 'pos' === $source || $later || ! current_user_can( 'edit_shop_orders' ) ) {
			$args['created_via'] = Plugin::SOURCE;
			if ( $later ) {
				$meta[] = array(
					'key'     => Orders::META_FULFIL,
					'compare' => 'EXISTS',
				);
			}
		} elseif ( 'web' === $source ) {
			$made = $hpos ? array( 'field' => 'created_via' ) : array( 'key' => '_created_via' );
			// Orders a plugin made without saying where come from the web too.
			$not_pos = array(
				'relation' => 'OR',
				$made + array(
					'value'   => Plugin::SOURCE,
					'compare' => '!=',
				),
				$made + array( 'compare' => 'NOT EXISTS' ),
			);
			if ( $hpos ) {
				$args['field_query'] = $not_pos;
			} else {
				$meta[] = $not_pos;
			}
		}
		return array(
			'args'    => $args,
			'meta'    => $meta,
			'later'   => $later,
			'not_pos' => $not_pos,
		);
	}

	private static function run_wc_order_query( array $args, array $meta ) {
		$hpos = OrderUtil::custom_orders_table_usage_is_enabled();
		if ( $meta && $hpos ) {
			$args['meta_query'] = $meta; // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_query
			return wc_get_orders( $args );
		}
		if ( ! $meta ) {
			return wc_get_orders( $args );
		}
		// The legacy order store drops a meta_query passed to wc_get_orders().
		$legacy = static function ( $query ) use ( $meta ) {
			foreach ( $meta as $clause ) {
				$query['meta_query'][] = $clause;
			}
			return $query;
		};
		add_filter( 'woocommerce_order_data_store_cpt_get_orders_query', $legacy );
		try {
			return wc_get_orders( $args );
		} finally {
			remove_filter( 'woocommerce_order_data_store_cpt_get_orders_query', $legacy );
		}
	}

	public static function create_order( WP_REST_Request $request ) {
		$order = Orders::create( (array) $request->get_json_params() );
		return is_wp_error( $order ) ? $order : self::order_payload( $order );
	}

	public static function orders( WP_REST_Request $request ) {
		$hpos    = OrderUtil::custom_orders_table_usage_is_enabled();
		$spec    = self::source_query_args( $request['source'], $hpos );
		$later   = $spec['later'];
		$not_pos = $spec['not_pos'];
		$meta    = $spec['meta'];
		$args    = array_merge(
			array(
				'limit'    => 25,
				'page'     => max( 1, (int) $request['page'] ),
				'paginate' => true,
				'orderby'  => 'date ID',
				'order'    => 'DESC',
				'type'     => 'shop_order',
			),
			$spec['args']
		);
		$customer = max( 0, (int) $request['customer_id'] );
		if ( $customer ) {
			$args['customer_id'] = $customer;
		}
		$status = preg_replace( '/^wc-/', '', Plugin::text( $request['status'] ) );
		if ( isset( wc_get_order_statuses()[ 'wc-' . $status ] ) ) {
			$args['status'] = array( $status );
		}
		$search = trim( Plugin::text( $request['search'] ) );
		if ( '' !== $search ) {
			$order = ctype_digit( ltrim( $search, '#' ) ) ? wc_get_order( (int) ltrim( $search, '#' ) ) : null;
			$fits  = $order instanceof WC_Order && self::can_see( $order )
				&& ( isset( $args['created_via'] ) ? Plugin::is_pos_order( $order ) : null === $not_pos || ! Plugin::is_pos_order( $order ) )
				&& ( ! isset( $args['status'] ) || $order->has_status( $args['status'] ) )
				&& ( ! $customer || $order->get_customer_id() === $customer )
				&& ( ! $later || $order->get_meta( Orders::META_FULFIL ) );
			if ( $fits ) {
				$orders = array( $order );
				$pages  = 1;
			} elseif ( $hpos ) {
				// Not an order number, so perhaps a phone number. On this store wc_order_search() stops at ten matches.
				$args['s'] = $search;
			} else {
				// The legacy order store ignores an 's' query arg.
				$ids              = wc_order_search( $search );
				$args['post__in'] = $ids ? $ids : array( 0 );
			}
		}
		if ( ! isset( $orders ) ) {
			$result = self::run_wc_order_query( $args, $meta );
			$orders = $result->orders;
			$pages  = $result->max_num_pages;
		}
		return array(
			'orders'      => array_map( array( __CLASS__, 'order_summary' ), $orders ),
			'total'       => isset( $result ) ? (int) $result->total : count( $orders ),
			'total_pages' => (int) $pages,
		);
	}

	public static function order( WP_REST_Request $request ) {
		$order = self::find_order( $request['id'] );
		return is_wp_error( $order ) ? $order : self::order_payload( $order );
	}

	public static function refund_order( WP_REST_Request $request ) {
		return self::change_order( $request, array( Orders::class, 'refund' ) );
	}

	public static function exchange_order( WP_REST_Request $request ) {
		return Orders::exchange_order( (int) $request['id'], (array) $request->get_json_params() );
	}

	public static function reprint_order( WP_REST_Request $request ) {
		$order = self::find_order( $request['id'] );
		return is_wp_error( $order ) ? $order : Fiscal::reprint( $order );
	}

	public static function pay_order( WP_REST_Request $request ) {
		return self::change_order( $request, array( Orders::class, 'take_payment' ) );
	}

	public static function order_status( WP_REST_Request $request ) {
		return self::change_order( $request, array( Orders::class, 'set_status' ) );
	}

	public static function order_note( WP_REST_Request $request ) {
		return self::change_order( $request, array( Orders::class, 'add_note' ) );
	}

	/**
	 * One till at a time changes an order, and the order is loaded only once the lock is held, so a refund
	 * or payment another till has just saved is counted.
	 */
	private static function change_order( WP_REST_Request $request, callable $change ) {
		return Orders::locked(
			'shoptill_order_' . (int) $request['id'],
			static function () use ( $request, $change ) {
				$order = self::find_order( $request['id'] );
				if ( is_wp_error( $order ) ) {
					return $order;
				}
				// A retry after a lost response carries the same request_id and gets the order as it now stands.
				$body       = (array) $request->get_json_params();
				$request_id = isset( $body['request_id'] ) ? sanitize_key( $body['request_id'] ) : '';
				if ( Orders::request_done( $order, $request_id ) ) {
					Orders::settle_if_cleared( $order );
					$payload = self::order_payload( $order );
					foreach ( $order->get_refunds() as $refund ) {
						if ( $refund->get_meta( Orders::META_REQUEST ) === $request_id ) {
							Fiscal::seal_refund( $refund, $order );
							$payload['credit_note'] = Orders::credit_note_payload( $refund, $order );
							break;
						}
					}
					return $payload;
				}
				$result = $change( $order, $body );
				if ( is_wp_error( $result ) ) {
					return $result;
				}
				$payload = self::order_payload( wc_get_order( $order->get_id() ) );
				if ( $result instanceof WC_Order_Refund ) {
					$payload['credit_note'] = Orders::credit_note_payload( $result, $order );
				}
				return $payload;
			}
		);
	}

	/**
	 * Counts an email the till sends a customer against the hour's limits, or says the limit is reached.
	 */
	public static function count_mail( WC_Order $order ) {
		// Counted under a lock, or sends made at once would all pass the check before any was counted.
		return Orders::locked(
			'shoptill_mail_' . get_current_user_id() . '_' . $order->get_id(),
			static function () use ( $order ) {
				$hour   = intdiv( time(), HOUR_IN_SECONDS );
				$limits = array(
					'shoptill_mail_' . get_current_user_id() . '_' . $hour    => self::MAIL_PER_USER,
					'shoptill_mail_order_' . $order->get_id() . '_' . $hour => self::MAIL_PER_ORDER,
				);
				foreach ( $limits as $key => $max ) {
					if ( (int) get_transient( $key ) >= $max ) {
						return new WP_Error( 'shoptill_email_limit', __( 'That is as many emails as can be sent for now. Try again in an hour.', 'shoptill' ), array( 'status' => 429 ) );
					}
				}
				foreach ( $limits as $key => $max ) {
					set_transient( $key, (int) get_transient( $key ) + 1, HOUR_IN_SECONDS );
				}
				return true;
			}
		);
	}

	public static function email_receipt( WP_REST_Request $request ) {
		$order = self::find_order( $request['id'] );
		if ( is_wp_error( $order ) ) {
			return $order;
		}
		$raw   = trim( Plugin::text( $request['email'] ) );
		$email = sanitize_email( $raw );
		if ( '' !== $raw && ! is_email( $email ) ) {
			return new WP_Error( 'shoptill_email', __( 'That email address is not valid.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$to = $email ? $email : $order->get_billing_email();
		if ( ! $to ) {
			return new WP_Error( 'shoptill_email', __( 'This order has no email address.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$counted = self::count_mail( $order );
		if ( is_wp_error( $counted ) ) {
			return $counted;
		}

		// Sent to the address given without replacing the one already on the order.
		$recipient = static function () use ( $to ) {
			return $to;
		};
		$sent      = false;
		$result    = static function ( $ok, $id ) use ( &$sent ) {
			$sent = $sent || ( $ok && 'customer_invoice' === $id );
		};
		add_filter( 'woocommerce_email_recipient_customer_invoice', $recipient, 99 );
		add_action( 'woocommerce_email_sent', $result, 10, 2 );
		Emails::sending_receipt( true );
		try {
			WC()->mailer()->emails['WC_Email_Customer_Invoice']->trigger( $order->get_id(), $order );
		} finally {
			Emails::sending_receipt( false );
			remove_action( 'woocommerce_email_sent', $result, 10 );
			remove_filter( 'woocommerce_email_recipient_customer_invoice', $recipient, 99 );
		}
		if ( ! $sent ) {
			return new WP_Error( 'shoptill_email_failed', __( 'The shop could not send the email. Check its mail settings in WordPress.', 'shoptill' ), array( 'status' => 502 ) );
		}
		if ( $email && ! $order->get_billing_email() ) {
			// A walk-in sale keeps the address it was sent to, so the order can be found by it later.
			$order->set_billing_email( $email );
			$order->save();
		}

		/* translators: %s: email address */
		$order->add_order_note( sprintf( __( 'Receipt emailed to %s from the till.', 'shoptill' ), $to ) );
		return array( 'ok' => true );
	}

	private static function order_summary( WC_Order $order ) {
		return array(
			'id'              => $order->get_id(),
			'number'          => $order->get_order_number(),
			'status'          => $order->get_status(),
			'date'            => $order->get_date_created() ? $order->get_date_created()->getTimestamp() : null,
			'total'           => (float) $order->get_total(),
			'refunded'        => (float) $order->get_total_refunded(),
			'customer'        => trim( $order->get_formatted_billing_full_name() ),
			'payment'         => $order->get_payment_method_title(),
			'pos'             => Plugin::is_pos_order( $order ),
			'client_id'       => $order->get_meta( Orders::META_CLIENT_ID ),
			'item_count'      => $order->get_item_count(),
			'shipping_method' => $order->get_shipping_method(),
			'fulfil'          => (string) $order->get_meta( Orders::META_FULFIL ),
			'needs_review'    => 'yes' === $order->get_meta( Orders::META_NEEDS_REVIEW ),
			'tax_exempt'      => 'yes' === $order->get_meta( 'is_vat_exempt' ),
		);
	}

	/**
	 * WooCommerce formats an address as HTML lines for the country's layout.
	 */
	private static function address_lines( $html ) {
		$lines = array_map(
			static function ( $line ) {
				return trim( html_entity_decode( wp_strip_all_tags( $line ), ENT_QUOTES | ENT_HTML5, 'UTF-8' ) );
			},
			preg_split( '/<br\s*\/?>/i', (string) $html )
		);
		return array_values( array_filter( $lines, 'strlen' ) );
	}

	public static function order_payload( WC_Order $order ) {
		$items = array();
		foreach ( $order->get_items() as $item ) {
			/** @var \WC_Order_Item_Product $item */
			$product = $item->get_product();
			$taxes   = $item->get_taxes()['total'] ?? array();
			$items[] = array(
				'id'           => $item->get_id(),
				'product_id'   => $item->get_variation_id() ? $item->get_variation_id() : $item->get_product_id(),
				'name'         => $item->get_name(),
				'sku'          => $product ? $product->get_sku() : '',
				'qty'          => $item->get_quantity(),
				'qty_refunded' => -1 * $order->get_qty_refunded_for_item( $item->get_id() ),
				'subtotal'     => (float) $item->get_subtotal(),
				'subtotal_tax' => (float) $item->get_subtotal_tax(),
				'total'        => (float) $item->get_total(),
				'total_tax'    => (float) $item->get_total_tax(),
				'taxes'        => array_values( array_map( 'floatval', $taxes ) ),
				// What refunds took already, so the till can price the last units back the way the refund does.
				'refunded'     => (float) $order->get_total_refunded_for_item( $item->get_id() ),
				'tax_refunded' => array_map(
					static function ( $rate_id ) use ( $order, $item ) {
						return (float) $order->get_tax_refunded_for_item( $item->get_id(), $rate_id );
					},
					array_keys( $taxes )
				),
				'meta'         => array_values(
					array_map(
						static function ( $meta ) {
							return array(
								'key'   => wp_strip_all_tags( $meta->display_key ),
								'value' => html_entity_decode( wp_strip_all_tags( $meta->display_value ), ENT_QUOTES ),
							);
						},
						$item->get_formatted_meta_data()
					)
				),
			);
		}

		$taxes = array();
		foreach ( $order->get_tax_totals() as $tax ) {
			$taxes[] = array(
				'label'  => $tax->label,
				'amount' => (float) $tax->amount,
			);
		}

		$refunds = array_map(
			static function ( WC_Order_Refund $refund ) {
				$legs = $refund->get_meta( Orders::META_REFUND_PAYMENTS );
				return array(
					'id'                 => $refund->get_id(),
					'amount'             => (float) $refund->get_amount(),
					'reason'             => $refund->get_reason(),
					'date'               => $refund->get_date_created() ? $refund->get_date_created()->getTimestamp() : null,
					'method'             => $refund->get_meta( Orders::META_REFUND_BY ),
					'payments'           => is_array( $legs ) ? $legs : null,
					'credit_note_number' => (string) $refund->get_meta( Orders::META_CREDIT_NOTE ),
				);
			},
			$order->get_refunds()
		);

		$coupons = array();
		foreach ( $order->get_items( 'coupon' ) as $coupon ) {
			/** @var \WC_Order_Item_Coupon $coupon */
			$coupons[] = array(
				'code'     => $coupon->get_code(),
				'discount' => (float) $coupon->get_discount(),
			);
		}

		$register = $order->get_meta( Orders::META_REGISTER );
		$fees     = array();
		foreach ( $order->get_items( 'fee' ) as $fee ) {
			$fees[] = array(
				'name'      => $fee->get_name(),
				'total'     => (float) $fee->get_total(),
				'total_tax' => (float) $fee->get_total_tax(),
			);
		}
		$cashier  = (int) $order->get_meta( Orders::META_CASHIER );

		$payload = array_merge(
			self::order_summary( $order ),
			array(
				'items'              => $items,
				'coupons'            => $coupons,
				'subtotal'           => (float) $order->get_subtotal(),
				'shipping_total'     => (float) $order->get_shipping_total(),
				'shipping_tax'       => (float) $order->get_shipping_tax(),
				'fees'               => $fees,
				'discount_total'     => (float) $order->get_discount_total(),
				'discount_tax'       => (float) $order->get_discount_tax(),
				'total_tax'          => (float) $order->get_total_tax(),
				'taxes'              => $taxes,
				'prices_include_tax' => $order->get_prices_include_tax(),
				'payments'           => Orders::payments( $order ),
				'refunds'            => $refunds,
				'remaining_refund'   => (float) $order->get_remaining_refund_amount(),
				'owed'               => Orders::owed( $order ),
				'email'              => $order->get_billing_email(),
				'phone'              => $order->get_billing_phone(),
				'billing_address'    => self::address_lines( $order->get_formatted_billing_address() ),
				'shipping_address'   => self::address_lines( $order->get_formatted_shipping_address() ),
				'note'               => $order->get_customer_note(),
				'notes'              => array_map(
					static function ( $note ) {
						return array(
							'id'       => (int) $note->id,
							'content'  => html_entity_decode( wp_strip_all_tags( $note->content ), ENT_QUOTES ),
							'customer' => (bool) $note->customer_note,
							'date'     => $note->date_created ? $note->date_created->getTimestamp() : null,
							'by'       => 'system' === $note->added_by ? '' : $note->added_by,
						);
					},
					wc_get_order_notes( array( 'order_id' => $order->get_id() ) )
				),
				'register'            => is_array( $register ) ? $register : null,
				'customer_tax_exempt' => $order->get_customer_id() > 0 && get_userdata( $order->get_customer_id() ) && Orders::is_customer_vat_exempt( new \WC_Customer( $order->get_customer_id() ) ),
				'cashier'             => $cashier,
				'cashier_name'        => $cashier && get_userdata( $cashier ) ? get_userdata( $cashier )->display_name : '',
				'fiscal'              => Fiscal::order_fiscal( $order ),
			)
		);
		return apply_filters( 'shoptill_receipt_payload', $payload, $order );
	}
}
