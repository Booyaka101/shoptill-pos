<?php
namespace ShopTill;

use Automattic\WooCommerce\Utilities\DiscountsUtil;
use Exception;
use WC_Coupon;
use WC_Discounts;
use WC_Order;
use WC_Order_Item_Product;
use WC_Order_Refund;
use WC_Tax;
use WP_Error;

defined( 'ABSPATH' ) || exit;

/**
 * Turns a till cart into a WooCommerce order.
 *
 * Cart line shape: { product_id?, name?, qty, price?, tax_class?, discount? }. `price` and `discount`
 * are in the shop's own price terms (tax inclusive when the shop enters prices with tax), per line.
 * A line without product_id is a custom sale item.
 */
final class Orders {

	const META_CLIENT_ID    = '_shoptill_client_id';
	const META_PAYMENTS     = '_shoptill_payments';
	const META_PAID_DAY     = '_shoptill_paid_day';
	const META_REGISTER     = '_shoptill_register';
	const META_CASHIER      = '_shoptill_cashier';
	const META_REFUND_BY    = '_shoptill_refund_method';
	const META_OFF_OWED     = '_shoptill_off_owed';
	const META_OFFLINE      = '_shoptill_offline';
	const META_REQUESTS     = '_shoptill_requests';
	const META_REQUEST      = '_shoptill_request';
	const META_ATTEMPT      = '_shoptill_attempt';
	const META_FULFIL       = '_shoptill_fulfil';
	const META_TIP             = '_shoptill_tip';
	const META_NEEDS_REVIEW    = '_shoptill_needs_review';
	const META_REFUND_PAYMENTS = '_shoptill_refund_payments';
	const META_CREDIT_NOTE     = '_shoptill_credit_note_number';
	const META_EXCHANGE_CREDIT = '_shoptill_exchange_credit';
	const META_EXCHANGED_FROM  = '_shoptill_exchanged_from';
	const META_EXCHANGED_TO    = '_shoptill_exchanged_to';
	const META_CASH_ROUNDING   = '_shoptill_cash_rounding';
	const META_TERMINAL_TIP    = '_shoptill_terminal_tip';
	const META_SURCHARGE       = '_shoptill_surcharge';

	// What a web order goes through while it is packed and handed over.
	const FULFIL_STATUSES = array( 'processing', 'on-hold', 'completed' );

	// Web checkout methods whose money arrives after the order, which the customer may bring to the till instead.
	const PAID_LATER_GATEWAYS = array( 'bacs', 'cheque', 'cod' );

	// A sale reaching the server this long after it was rung up was queued offline and has already been paid.
	const LATE_AFTER = 120;

	/**
	 * Validate coupons against a cart and report how much each one takes off each line, without saving anything.
	 */
	public static function preview( array $payload ) {
		$dummy_problems = array();
		$dummy_rev      = false;
		$cashier_id     = self::cashier_id( $payload, $dummy_problems );
		$order = new WC_Order();
		$order->set_created_via( Plugin::SOURCE );
		$order->set_prices_include_tax( wc_prices_include_tax() );
		$order->set_currency( self::base_currency() );
		$customer = self::set_customer( $order, isset( $payload['customer_id'] ) ? (int) $payload['customer_id'] : 0 );
		$exempt   = self::resolve_tax_exempt( $payload, $customer, $cashier_id, false, $dummy_problems, $dummy_rev );
		if ( is_wp_error( $exempt ) ) {
			return $exempt;
		}
		$is_exempt = $exempt['exempt'];
		if ( $is_exempt ) {
			$order->update_meta_data( 'is_vat_exempt', 'yes' );
		}

		$items = self::build_items( isset( $payload['lines'] ) ? (array) $payload['lines'] : array(), false, $dummy_problems, $dummy_rev, $cashier_id );
		if ( is_wp_error( $items ) ) {
			return $items;
		}

		$register = ! empty( $payload['register_id'] ) ? Settings::register( Plugin::text( $payload['register_id'] ) ) : null;
		$location = self::tax_location( $payload, $order, $register );
		foreach ( $items as $index => $item ) {
			// WC_Discounts keys lines by item ID, so unsaved items need distinct placeholder IDs.
			$item->set_id( $index + 1 );
			if ( $is_exempt ) {
				$item->set_taxes( false );
			} else {
				$item->calculate_taxes( $location );
			}
			$order->add_item( $item );
		}

		// As in create_unlocked(): with tax-inclusive prices a minimum spend is checked against the order's tax too.
		// Sum item taxes in memory instead of calling $order->update_taxes(), which calls $order->save() and
		// would persist a ghost pending order on every preview request.
		$cart_taxes = array();
		foreach ( $items as $item ) {
			$taxes = $item->get_taxes();
			foreach ( (array) ( $taxes['total'] ?? array() ) as $rate_id => $tax ) {
				$cart_taxes[ $rate_id ] = ( $cart_taxes[ $rate_id ] ?? 0.0 ) + (float) $tax;
			}
		}
		$order->set_cart_tax( WC_Tax::round( array_sum( array_map( 'wc_round_tax_total', $cart_taxes ) ) ) );
		$discounts = new WC_Discounts( $order );
		$coupons   = array();
		foreach ( self::coupon_codes( $payload ) as $code ) {
			$coupon = new WC_Coupon( $code );
			if ( $coupon->get_id() ) {
				$result = $discounts->apply_coupon( $coupon );
			} else {
				/* translators: %s: coupon code */
				$result = new WP_Error( 'invalid_coupon', sprintf( __( 'Coupon "%s" does not exist.', 'shoptill' ), $code ) );
			}
			if ( is_wp_error( $result ) ) {
				return new WP_Error( 'shoptill_coupon', wp_strip_all_tags( $result->get_error_message() ), array( 'status' => 422, 'code' => $code ) );
			}
			$coupons[] = $coupon->get_code();
		}

		$by_coupon = $discounts->get_discounts_by_coupon();
		$by_item   = $discounts->get_discounts_by_item();
		$lines     = array();
		foreach ( $items as $index => $item ) {
			$lines[] = array( 'coupon_discount' => (float) ( $by_item[ $index + 1 ] ?? 0 ) );
		}

		return array(
			'coupons'    => array_map(
				static function ( $code ) use ( $by_coupon ) {
					return array(
						'code'     => $code,
						'discount' => (float) ( $by_coupon[ $code ] ?? 0 ),
					);
				},
				$coupons
			),
			'lines'      => $lines,
			'tax_exempt' => $is_exempt,
		);
	}

	/**
	 * The coupon rules WooCommerce only checks in the cart, which a till sale never goes through.
	 * Thrown messages are what WooCommerce reports the coupon was refused with.
	 */
	public static function check_coupon( $valid, WC_Coupon $coupon, WC_Discounts $discounts ) {
		$order = $discounts->get_object();
		if ( ! $valid || ! Plugin::is_pos_order( $order ) ) {
			return $valid;
		}
		// WooCommerce also accepts the signed-in user's address, which here is the cashier's.
		$allowed = $coupon->get_email_restrictions();
		$email   = strtolower( $order->get_billing_email() );
		if ( $allowed && ( ! $email || ! DiscountsUtil::is_coupon_emails_allowed( array( $email ), $allowed ) ) ) {
			throw new Exception( $coupon->get_coupon_error( WC_Coupon::E_WC_COUPON_NOT_YOURS_REMOVED ) ); // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped
		}
		if ( $coupon->get_usage_limit_per_user() && ! $order->get_customer_id() && ! $email ) {
			/* translators: %s: coupon code */
			throw new Exception( sprintf( __( 'Coupon "%s" is limited per customer. Choose the customer first.', 'shoptill' ), $coupon->get_code() ) ); // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped
		}
		// Saved orders list their coupons; a preview's are only in the discounts worked out so far.
		$others = array_diff( array_merge( $order->get_coupon_codes(), array_keys( $discounts->get_discounts_by_coupon() ) ), array( $coupon->get_code() ) );
		foreach ( $others as $code ) {
			$other = new WC_Coupon( $code );
			if ( $other->get_individual_use() ) {
				throw new Exception( $other->get_coupon_error( WC_Coupon::E_WC_COUPON_ALREADY_APPLIED_INDIV_USE_ONLY ) ); // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped
			}
		}
		if ( $others && $coupon->get_individual_use() ) {
			/* translators: %s: coupon code */
			throw new Exception( sprintf( __( 'Coupon "%s" can only be used on its own.', 'shoptill' ), $coupon->get_code() ) ); // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped
		}
		return $valid;
	}

	/**
	 * Create and pay a POS order. Idempotent on client_id so an offline till can retry safely.
	 */
	public static function create( array $payload ) {
		$client_id = isset( $payload['client_id'] ) ? sanitize_text_field( $payload['client_id'] ) : '';
		if ( ! preg_match( '/^[A-Za-z0-9-]{8,64}$/', $client_id ) ) {
			return new WP_Error( 'shoptill_client_id', __( 'Missing or malformed client_id.', 'shoptill' ), array( 'status' => 400 ) );
		}

		return Locks::with_keys(
			array( 'client_' . md5( $client_id ) ),
			static function () use ( $client_id, $payload ) {
				$row = self::find_idempotency( $client_id );
				if ( $row && ! empty( $row['order_id'] ) ) {
					$existing = wc_get_order( (int) $row['order_id'] );
					if ( $existing instanceof WC_Order ) {
						// A try that died after the order's first save left it pending without META_CLIENT_ID.
						if ( $existing->has_status( 'pending' ) && ! $existing->get_meta( self::META_CLIENT_ID ) ) {
							self::discard( $existing );
						} else {
							return $existing;
						}
					}
				}

				self::record_idempotency( $client_id, 0, 'pending' );

				// Acquire deterministic per-SKU stock locks and per-coupon locks instead of one store-wide lock.
				$resource_keys      = array();
				$locked_product_ids = array();
				if ( ! Settings::flag( 'allow_oversell', 'yes' ) ) {
					foreach ( isset( $payload['lines'] ) ? (array) $payload['lines'] : array() as $line ) {
						if ( is_array( $line ) && ! empty( $line['product_id'] ) ) {
							$pid                  = (int) $line['product_id'];
							$product              = wc_get_product( $pid );
							$stock_id             = $product
								? ( $product->managing_stock() ? $product->get_stock_managed_by_id() : $product->get_id() )
								: $pid;
							$resource_keys[]      = 'stock_' . $stock_id;
							$locked_product_ids[] = $pid;
							$locked_product_ids[] = $stock_id;
						}
					}
				}
				foreach ( self::coupon_codes( $payload ) as $code ) {
					$resource_keys[] = 'coupon_' . md5( strtolower( $code ) );
				}
				$locked_product_ids = array_values( array_unique( array_filter( $locked_product_ids ) ) );

				$create = static function () use ( $client_id, $payload, $locked_product_ids ) {
					foreach ( $locked_product_ids as $pid ) {
						Catalog::clear_product_cache_id( $pid );
					}
					return self::create_unlocked( $client_id, $payload );
				};

				$result = $resource_keys ? Locks::with_keys( $resource_keys, $create ) : $create();
				if ( is_wp_error( $result ) ) {
					self::delete_idempotency( $client_id );
				}
				return $result;
			}
		);
	}

	/**
	 * Run $fn holding a table-backed lease lock on $name.
	 */
	public static function locked( $name, callable $fn, $busy = '' ) {
		return Locks::with_keys( array( (string) $name ), $fn, $busy );
	}

	private static function find_idempotency( $client_id ) {
		global $wpdb;
		$table = Schema::table( 'idempotency' );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Primary-key lookup in custom idempotency table.
		return $wpdb->get_row(
			$wpdb->prepare( 'SELECT id_key, order_id, status FROM %i WHERE id_key = %s', $table, $client_id ),
			ARRAY_A
		);
	}

	private static function record_idempotency( $client_id, $order_id, $status ) {
		global $wpdb;
		$table = Schema::table( 'idempotency' );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Atomic idempotency claim/update in custom table.
		$wpdb->query(
			$wpdb->prepare(
				'INSERT INTO %i (id_key, order_id, status, created_at) VALUES (%s, NULLIF(%d, 0), %s, %d) ON DUPLICATE KEY UPDATE order_id = VALUES(order_id), status = VALUES(status)',
				$table,
				$client_id,
				(int) $order_id,
				$status,
				time()
			)
		);
	}

	private static function delete_idempotency( $client_id ) {
		global $wpdb;
		$table = Schema::table( 'idempotency' );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Removes failed/refused idempotency claim.
		$wpdb->query( $wpdb->prepare( 'DELETE FROM %i WHERE id_key = %s', $table, $client_id ) );
	}

	/**
	 * The payments the till took for an order, none for a web order it hasn't taken any on.
	 */
	public static function payments( WC_Order $order ) {
		return array_values( array_filter( (array) $order->get_meta( self::META_PAYMENTS ) ) );
	}

	/**
	 * What is still owed on an order: its total less what was paid and what refunds took off the debt.
	 */
	private static function balance( WC_Order $order, array $payments, $before_refund = PHP_INT_MAX ) {
		$decimals = wc_get_price_decimals();
		$paid     = array_sum( wp_list_pluck( $payments, 'amount' ) ) + (float) $order->get_meta( self::META_EXCHANGE_CREDIT );
		foreach ( $order->get_refunds() as $refund ) {
			if ( $refund->get_id() < $before_refund ) {
				// One made in WooCommerce on an order still waiting for its money can only come off what is owed.
				$paid += $refund->get_meta( self::META_REGISTER ) ? (float) $refund->get_meta( self::META_OFF_OWED ) : (float) $refund->get_amount();
			}
		}
		return round( (float) $order->get_total() - $paid, $decimals );
	}

	/**
	 * How much of a refund came off what the order owed rather than being paid back.
	 */
	public static function off_owed( WC_Order_Refund $refund ) {
		if ( $refund->get_meta( self::META_REGISTER ) ) {
			return (float) $refund->get_meta( self::META_OFF_OWED );
		}
		$order = wc_get_order( $refund->get_parent_id() );
		if ( ! $order instanceof WC_Order ) {
			return 0.0;
		}
		$owed = self::balance( $order, self::payments( $order ), $refund->get_id() );
		return $owed > self::tolerance( $order ) ? min( (float) $refund->get_amount(), $owed ) : 0.0;
	}

	/**
	 * How far the till's maths may be off WooCommerce's: about a cent per line.
	 */
	public static function tolerance( WC_Order $order ) {
		$decimals = wc_get_price_decimals();
		$tol      = round( ( count( $order->get_items() ) + 1 ) * pow( 10, -$decimals ), $decimals );
		return 0 === $decimals ? min( 1.0, $tol ) : $tol;
	}

	/**
	 * What the customer still has to pay on a POS order left on hold, or on a web order still waiting
	 * for its transfer, cheque or cash on delivery.
	 */
	public static function owed( WC_Order $order ) {
		if ( ! self::awaiting_payment( $order ) ) {
			return 0.0;
		}
		$owed = self::balance( $order, self::payments( $order ) );
		return $owed > self::tolerance( $order ) ? $owed : 0.0;
	}

	private static function awaiting_payment( WC_Order $order ) {
		if ( Plugin::is_pos_order( $order ) ) {
			// Pending without a client_id is a sale that died while saving, which its retry replaces.
			return $order->has_status( 'on-hold' ) || ( $order->has_status( 'pending' ) && $order->get_meta( self::META_CLIENT_ID ) );
		}
		$gateway = $order->get_payment_method();
		// Cash on delivery goes to processing unpaid, and WooCommerce dates it paid on the way there.
		if ( 'cod' === $gateway ) {
			return $order->has_status( array( 'pending', 'on-hold', 'processing' ) );
		}
		return in_array( $gateway, self::PAID_LATER_GATEWAYS, true ) && $order->has_status( array( 'pending', 'on-hold' ) ) && ! $order->get_date_paid();
	}

	/**
	 * Moves an order along as it is packed, collected or shipped: a web order, or a paid till sale the
	 * customer takes later. Other till sales keep the status the till gave them, which says whether they are paid.
	 */
	public static function set_status( WC_Order $order, array $payload ) {
		$till    = Plugin::is_pos_order( $order );
		$allowed = $till ? array( 'processing', 'completed' ) : self::FULFIL_STATUSES;
		if ( 'shop_order' !== $order->get_type() || ! $order->has_status( $allowed ) || ( $till && ( ! $order->get_meta( self::META_FULFIL ) || ! $order->get_date_paid() ) ) ) {
			return new WP_Error( 'shoptill_status', __( 'Only orders being packed, collected or delivered can change status here.', 'shoptill' ), array( 'status' => 409 ) );
		}
		$status = sanitize_key( $payload['status'] ?? '' );
		if ( ! in_array( $status, $allowed, true ) ) {
			return new WP_Error( 'shoptill_status', __( 'Unknown order status.', 'shoptill' ), array( 'status' => 422 ) );
		}
		// On hold is how a bank transfer or cheque waits for its money, and moving it on would mark it paid.
		if ( 'on-hold' !== $status && $order->has_status( 'on-hold' ) && ! $order->get_date_paid() ) {
			return new WP_Error( 'shoptill_status', __( 'This order has not been paid yet. Take the payment here, or mark it paid in WooCommerce once the money arrives.', 'shoptill' ), array( 'status' => 409 ) );
		}
		if ( ! $order->update_status( $status, __( 'At the till.', 'shoptill' ), true ) ) {
			return new WP_Error( 'shoptill_status', __( 'The order status could not be changed.', 'shoptill' ), array( 'status' => 500 ) );
		}
		return $order;
	}

	/**
	 * A note on the order, for staff or for the customer, who is sent it when customer emails are on.
	 */
	public static function add_note( WC_Order $order, array $payload ) {
		$note = trim( sanitize_textarea_field( Plugin::text( $payload['note'] ?? '' ) ) );
		if ( '' === $note ) {
			return new WP_Error( 'shoptill_note', __( 'Write the note first.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$customer = ! empty( $payload['customer'] );
		if ( $customer && $order->get_billing_email() && Emails::to_customer( $order ) ) {
			$counted = Rest::count_mail( $order );
			if ( is_wp_error( $counted ) ) {
				return $counted;
			}
		}
		self::staff_note( $order, $note, $customer );
		// After the note, so a request that dies between the two leaves it twice rather than not at all.
		self::remember_request( $order, $payload );
		$order->save();
		return $order;
	}

	/**
	 * A note in the name of whoever is signed in to the till.
	 */
	private static function staff_note( WC_Order $order, $note, $customer = false ) {
		// WooCommerce only names the writer for staff who can edit the order, and a cashier may not.
		$by = static function ( $data ) {
			$data['comment_author']       = wp_get_current_user()->display_name;
			$data['comment_author_email'] = wp_get_current_user()->user_email;
			return $data;
		};
		add_filter( 'woocommerce_new_order_note_data', $by );
		try {
			$order->add_order_note( mb_substr( $note, 0, 1000 ), $customer ? 1 : 0 );
		} finally {
			remove_filter( 'woocommerce_new_order_note_data', $by );
		}
	}

	/**
	 * Take some or all of what is owed: on a POS order sold on account or synced underpaid, or on a web order.
	 */
	public static function take_payment( WC_Order $order, array $payload ) {
		$owed = self::owed( $order );
		if ( ! $owed ) {
			return new WP_Error( 'shoptill_not_owed', __( 'Nothing is owed on this order.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$tol = self::tolerance( $order );
		$new = self::sanitize_payments( isset( $payload['payments'] ) ? (array) $payload['payments'] : array() );
		if ( is_wp_error( $new ) ) {
			return $new;
		}
		$amount = array_sum( wp_list_pluck( $new, 'amount' ) );
		if ( ! $new || $amount > $owed + $tol ) {
			/* translators: %s: amount owed */
			return new WP_Error( 'shoptill_payment', sprintf( __( 'Take no more than the %s owed.', 'shoptill' ), wc_format_decimal( $owed, wc_get_price_decimals() ) ), array( 'status' => 422 ) );
		}

		$register = Settings::register( isset( $payload['register_id'] ) ? Plugin::text( $payload['register_id'] ) : '' );
		if ( ! $register ) {
			return new WP_Error( 'shoptill_register', __( 'Unknown register.', 'shoptill' ), array( 'status' => 422 ) );
		}
		// A later payment goes in the drawer it was taken at, on the day it was taken, so reports find it by both.
		foreach ( $new as &$row ) {
			$row['paid_at']     = time();
			$row['register_id'] = $register['id'];
		}
		unset( $row );
		$payments = array_merge( self::payments( $order ), $new );
		$order->add_meta_data( self::META_PAID_DAY, wp_date( 'Y-m-d' ) );
		self::set_payments( $order, $payments );
		self::remember_request( $order, $payload );
		$order->add_order_note(
			sprintf(
				/* translators: 1: amount, 2: cashier, 3: register */
				__( '%1$s paid at the till by %2$s on %3$s.', 'shoptill' ),
				wc_price( $amount ),
				wp_get_current_user()->display_name,
				$register['name']
			)
		);
		if ( self::balance( $order, $payments ) <= $tol ) {
			self::settle( $order, __( 'Paid in full.', 'shoptill' ) );
		} else {
			$order->save();
		}
		return wc_get_order( $order->get_id() );
	}

	/**
	 * Whether a refund or payment with this request_id has already been made on the order.
	 */
	public static function request_done( WC_Order $order, $request_id ) {
		if ( '' === $request_id ) {
			return false;
		}
		if ( in_array( $request_id, (array) $order->get_meta( self::META_REQUESTS ), true ) ) {
			return true;
		}
		foreach ( $order->get_refunds() as $refund ) {
			if ( $refund->get_meta( self::META_REQUEST ) === $request_id ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Keeps the request_id on the order, to be saved with the payment it made.
	 */
	private static function remember_request( WC_Order $order, array $payload ) {
		$request_id = isset( $payload['request_id'] ) ? sanitize_key( $payload['request_id'] ) : '';
		if ( '' !== $request_id ) {
			$seen = array_filter( (array) $order->get_meta( self::META_REQUESTS ) );
			$order->update_meta_data( self::META_REQUESTS, array_slice( array_merge( $seen, array( $request_id ) ), -20 ) );
		}
	}

	/**
	 * Marks the order paid in the same save as whatever else is pending on it, so a retry never finds
	 * its request done and the order still waiting for payment.
	 */
	private static function settle( WC_Order $order, $note ) {
		$order->set_date_paid( time() );
		// A web order goes on to be packed or collected, as it would once its gateway had been paid.
		$status = Plugin::is_pos_order( $order ) ? self::paid_status( $order ) : apply_filters( 'woocommerce_payment_complete_order_status', $order->needs_processing() ? 'processing' : 'completed', $order->get_id(), $order ); // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedHooknameFound -- Core WooCommerce hook.
		$order->set_status( $status, $note );
		$order->save();
	}

	/**
	 * A paid till sale waits in processing while it is collected or delivered.
	 */
	private static function paid_status( WC_Order $order ) {
		return $order->get_meta( self::META_FULFIL ) ? 'processing' : Settings::order_status();
	}

	/**
	 * How a sale gets to a customer who doesn't take it away: null for one who does.
	 */
	private static function fulfilment( array $payload ) {
		$how = sanitize_key( Plugin::text( $payload['fulfil'] ?? '' ) );
		if ( '' === $how ) {
			return null;
		}
		if ( ! in_array( $how, array( 'collect', 'deliver' ), true ) ) {
			return new WP_Error( 'shoptill_fulfil', __( 'Choose collect or deliver.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$to = array();
		if ( 'deliver' === $how ) {
			$given = isset( $payload['ship_to'] ) && is_array( $payload['ship_to'] ) ? $payload['ship_to'] : array();
			$to    = Rest::address_input( $given );
			foreach ( array( 'first_name', 'last_name', 'company', 'phone' ) as $key ) {
				$to[ $key ] = sanitize_text_field( Plugin::text( $given[ $key ] ?? '' ) );
			}
			if ( '' === $to['address_1'] || '' === $to['city'] || ! isset( WC()->countries->get_shipping_countries()[ $to['country'] ] ) ) {
				return new WP_Error( 'shoptill_fulfil', __( 'A delivery needs a street, a town and a country the shop delivers to.', 'shoptill' ), array( 'status' => 422 ) );
			}
		}
		return array( $how, $to );
	}

	/**
	 * Marks paid an order waiting for its money that refunds have left owing nothing. Run again on a
	 * retried refund, in case the first died before it got this far. A paid sale put on hold stays there.
	 */
	public static function settle_if_cleared( WC_Order $order ) {
		if ( self::awaiting_payment( $order ) && ! $order->get_date_paid() && self::balance( $order, self::payments( $order ) ) <= self::tolerance( $order ) ) {
			self::settle( $order, __( 'Nothing left to pay.', 'shoptill' ) );
		}
	}

	private static function create_unlocked( $client_id, array $payload ) {
		if ( isset( $payload['tip'] ) && ( ! is_numeric( $payload['tip'] ) || ! is_finite( (float) $payload['tip'] ) || $payload['tip'] < 0 ) ) {
			return new WP_Error( 'shoptill_tip', __( 'The tip must be a number, zero or more.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$sent_at      = isset( $payload['created_at'] ) ? (int) $payload['created_at'] : 0;
		$created_at   = $sent_at && $sent_at <= time() && $sent_at > time() - 30 * DAY_IN_SECONDS ? $sent_at : 0;
		// Clock-drift (>120s) and explicit offline flag both grant sync leniency, while live RBAC stays strict.
		$late         = $sent_at && $sent_at < time() - self::LATE_AFTER;
		$offline      = $late || ! empty( $payload['offline'] );
		$needs_review = false;
		$problems     = array();
		if ( $late && ! $created_at ) {
			/* translators: %s: date the sale was made */
			$problems[] = sprintf( __( 'Made on %s, more than 30 days before it synced, so it is dated today.', 'shoptill' ), wp_date( get_option( 'date_format' ), $sent_at ) );
		}

		$register_id = isset( $payload['register_id'] ) ? Plugin::text( $payload['register_id'] ) : '';
		$register    = Settings::register( $register_id );
		if ( ! $register ) {
			if ( ! $offline ) {
				return new WP_Error( 'shoptill_register', __( 'Unknown register.', 'shoptill' ), array( 'status' => 422 ) );
			}
			$register   = array(
				'id'     => sanitize_key( $register_id ),
				'name'   => sanitize_text_field( $register_id ),
				'outlet' => '',
			);
			$problems[] = __( 'The register this sale was taken on has since been removed.', 'shoptill' );
		}
		if ( $created_at ) {
			$sale_day = wp_date( 'Y-m-d', $created_at );
			if ( $sale_day !== wp_date( 'Y-m-d' ) && self::register_day_closed( $sale_day, $register['id'] ) ) {
				$created_at = 0;
				$problems[] = sprintf(
					/* translators: %s: date the sale was made */
					__( 'Made on %s after that register day was closed, so it is dated today.', 'shoptill' ),
					wp_date( get_option( 'date_format' ), $sent_at )
				);
			}
		}

		$payments = self::sanitize_payments( isset( $payload['payments'] ) ? (array) $payload['payments'] : array(), $offline );
		if ( is_wp_error( $payments ) ) {
			return $payments;
		}

		$cashier_id = self::cashier_id( $payload, $problems );
		$items      = self::build_items( isset( $payload['lines'] ) ? (array) $payload['lines'] : array(), $offline, $problems, $needs_review, $cashier_id );
		if ( is_wp_error( $items ) ) {
			return $items;
		}

		$fulfil = self::fulfilment( $payload );
		$given  = array_key_exists( 'delivery_charge', $payload ) ? $payload['delivery_charge'] : null;
		$charge = null !== $given ? round( self::number( $given ), wc_get_price_decimals() ) : 0.0;
		if ( null !== $given && ( ! is_numeric( $given ) || ! is_finite( (float) $given ) || $charge < 0 ) ) {
			return new WP_Error( 'shoptill_delivery_charge', __( 'The delivery charge must be an amount.', 'shoptill' ), array( 'status' => 422 ) );
		}
		if ( $charge && ( is_wp_error( $fulfil ) || 'deliver' !== $fulfil[0] ) ) {
			if ( ! $offline ) {
				return new WP_Error( 'shoptill_delivery_charge', __( 'A delivery charge needs the sale marked for delivery.', 'shoptill' ), array( 'status' => 422 ) );
			}
			$problems[] = sprintf(
				/* translators: %s: amount */
				__( 'The %s delivery charge was dropped, since the sale waits to be collected.', 'shoptill' ),
				wc_price( $charge )
			);
			$charge = 0.0;
		}
		if ( is_wp_error( $fulfil ) && ! $offline ) {
			return $fulfil;
		} elseif ( is_wp_error( $fulfil ) ) {
			/* translators: %s: what was wrong with the delivery details */
			$problems[] = sprintf( __( '%s So it waits to be collected.', 'shoptill' ), $fulfil->get_error_message() );
			$fulfil     = array( 'collect', array() );
		}

		$order = new WC_Order();
		$order->set_created_via( Plugin::SOURCE );
		$order->set_prices_include_tax( wc_prices_include_tax() );
		$order->set_currency( self::base_currency() );
		$customer = self::set_customer( $order, isset( $payload['customer_id'] ) ? (int) $payload['customer_id'] : 0 );
		$exempt   = self::resolve_tax_exempt( $payload, $customer, $cashier_id, $offline, $problems, $needs_review );
		if ( is_wp_error( $exempt ) ) {
			return $exempt;
		}
		$is_exempt = $exempt['exempt'];
		if ( $is_exempt ) {
			$order->update_meta_data( 'is_vat_exempt', 'yes' );
			if ( '' !== $exempt['reason'] ) {
				$order->update_meta_data( '_shoptill_tax_exempt_reason', $exempt['reason'] );
			}
			if ( '' !== $exempt['certificate'] ) {
				$order->update_meta_data( '_shoptill_tax_exempt_ref', $exempt['certificate'] );
			}
		}
		$order->update_meta_data( self::META_REGISTER, $register );
		$order->update_meta_data( self::META_CASHIER, $cashier_id );
		// A note for staff only goes with the order's notes, off the receipt and the customer's emails.
		$staff_note = ! empty( $payload['note_private'] ) && ! empty( $payload['note'] ) ? sanitize_textarea_field( Plugin::text( $payload['note'] ) ) : '';
		if ( ! empty( $payload['note'] ) && ! $staff_note ) {
			$order->set_customer_note( sanitize_textarea_field( $payload['note'] ) );
		}
		if ( $created_at ) {
			$order->set_date_created( $created_at );
		}
		if ( $offline ) {
			$order->update_meta_data( self::META_OFFLINE, 'yes' );
		}
		if ( $fulfil ) {
			$order->update_meta_data( self::META_FULFIL, $fulfil[0] );
			foreach ( $fulfil[1] as $key => $value ) {
				$order->{"set_shipping_$key"}( $value );
			}
		}
		$location = self::tax_location( $payload, $order, $register );

		$order->update_meta_data( self::META_ATTEMPT, $client_id );
		foreach ( $items as $item ) {
			$order->add_item( $item );
		}
		// The charge screen adds the gratuity after tax, so it must stay tax-free here too.
		if ( ! empty( $payload['tip'] ) && is_numeric( $payload['tip'] ) && $payload['tip'] > 0 ) {
			$tip_amount = round( (float) $payload['tip'], wc_get_price_decimals() );
			if ( $tip_amount > 0 ) {
				self::add_fee_item( $order, __( 'Tip', 'shoptill' ), $tip_amount, 'none', '', self::META_TIP );
			}
		}

		if ( $charge ) {
			$shipping           = new \WC_Order_Item_Shipping();
			$shipping_tax_class = self::shipping_tax_class( $order, $location );
			$shipping->set_method_id( 'shoptill_delivery' );
			$shipping->set_method_title( __( 'Delivery', 'shoptill' ) );
			$shipping->update_meta_data( '_shoptill_shipping_tax_class', $shipping_tax_class );
			// In the shop's price terms, like a line's price; the tax is worked out below.
			$shipping->set_total( self::exclude_tax( $charge, $shipping_tax_class, true, $location ) );
			if ( $is_exempt ) {
				$shipping->set_taxes(
					array(
						'total'    => array(),
						'subtotal' => array(),
					)
				);
			}
			$order->add_item( $shipping );
		}
		$track_attempt = static function ( $new_order_id ) use ( $client_id ) {
			self::record_idempotency( $client_id, (int) $new_order_id, 'attempt' );
		};
		add_action( 'woocommerce_new_order', $track_attempt, 5 );
		try {
			// Line taxes must exist before coupons: with tax-inclusive prices WC_Discounts works off subtotal + subtotal tax.
			$order->calculate_totals( true );

			foreach ( self::coupon_codes( $payload ) as $code ) {
				$applied = $order->apply_coupon( $code );
				if ( ! is_wp_error( $applied ) ) {
					continue;
				}
				if ( ! $offline ) {
					self::discard( $order );
					return new WP_Error( 'shoptill_coupon', wp_strip_all_tags( $applied->get_error_message() ), array( 'status' => 422, 'code' => $code ) );
				}
				/* translators: 1: coupon code, 2: reason */
				$problems[] = sprintf( __( 'Coupon %1$s was not applied: %2$s', 'shoptill' ), $code, wp_strip_all_tags( $applied->get_error_message() ) );
			}

			self::apply_line_discounts( $order, $items, (array) $payload['lines'] );
			$order->calculate_totals( true );
			if ( ! $is_exempt && apply_filters( 'shoptill_keep_shelf_prices', $location === self::base_location(), $order, $location ) ) {
				self::keep_shelf_prices( $order );
			}
			self::keep_delivery_price( $order, $charge, $is_exempt, $location );

			$decimals = wc_get_price_decimals();
			if ( self::add_payment_fees( $order, $payments, $decimals ) ) {
				$order->calculate_totals( false );
			}
			$due       = (float) $order->get_total();
			$tolerance = self::tolerance( $order );
			if ( '5c' === Settings::cash_rounding() && $payments ) {
				$cash_paid = 0.0;
				$non_cash  = 0.0;
				foreach ( $payments as $p ) {
					if ( 'cash' === $p['method'] ) {
						$cash_paid += (float) $p['amount'];
					} else {
						$non_cash += (float) $p['amount'];
					}
				}
				$remaining = round( $due - $non_cash, $decimals );
				if ( $cash_paid > 0 && $remaining > 0 ) {
					$rounded_cash  = round( round( $remaining * 20, 0, PHP_ROUND_HALF_UP ) / 20, $decimals );
					$rounding_diff = round( $rounded_cash - $remaining, $decimals );
					if ( 0.0 !== $rounding_diff && ( $offline || abs( $cash_paid - $rounded_cash ) <= $tolerance ) ) {
						self::add_fee_item( $order, __( 'Cash rounding', 'shoptill' ), $rounding_diff, 'none', '', self::META_CASH_ROUNDING );
						$order->update_meta_data( self::META_CASH_ROUNDING, $rounding_diff );
						$order->calculate_totals( false );
						$due = (float) $order->get_total();
					}
				}
			}

			$shortfall = self::balance( $order, $payments );
			$pay_later = ! empty( $payload['pay_later'] ) && $order->get_customer_id() && Settings::flag( 'pay_later' );
			$on_hold   = false;
			// Coupons priced offline, or while the shop couldn't be asked, can come to something else by now. The
			// customer paid what the till showed, so the difference is noted rather than the sale refused.
			$drifted = self::coupon_codes( $payload ) && isset( $payload['expected_total'] ) && abs( self::number( $payload['expected_total'] ) - ( $due - $shortfall ) ) <= $tolerance;
			$lenient = $offline || $drifted;
			if ( $shortfall > $tolerance && $pay_later ) {
				$on_hold = true;
				/* translators: %s: amount */
				$problems[] = sprintf( __( 'Sold on account: %s to pay later.', 'shoptill' ), wc_price( $shortfall ) );
			} elseif ( $shortfall > $tolerance ) {
				if ( ! $lenient ) {
					self::discard( $order );
					return new WP_Error(
						'shoptill_underpaid',
						/* translators: 1: payments, 2: order total */
						sprintf( __( 'Payments (%1$s) do not cover the order total (%2$s).', 'shoptill' ), wc_format_decimal( $due - $shortfall, $decimals ), wc_format_decimal( $due, $decimals ) ),
						array(
							'status' => 422,
							'total'  => $due,
						)
					);
				}
				$on_hold = true;
				/* translators: %s: amount */
				$problems[] = sprintf( __( 'Payments fall %s short of the total, so the order is on hold.', 'shoptill' ), wc_price( $shortfall ) );
			} elseif ( -$shortfall > $tolerance ) {
				if ( ! $lenient ) {
					self::discard( $order );
					/* translators: 1: payments, 2: order total */
					return new WP_Error( 'shoptill_overpaid', sprintf( __( 'Payments (%1$s) come to more than the order total (%2$s).', 'shoptill' ), wc_format_decimal( $due - $shortfall, $decimals ), wc_format_decimal( $due, $decimals ) ), array( 'status' => 422 ) );
				}
				/* translators: %s: amount */
				$problems[] = sprintf( __( 'Payments add up to %s more than the total.', 'shoptill' ), wc_price( -$shortfall ) );
			}

			if ( isset( $payload['expected_total'] ) && abs( self::number( $payload['expected_total'] ) - $due ) >= 0.5 * pow( 10, -$decimals ) ) {
				$problems[] = sprintf(
					/* translators: 1: total shown on the till, 2: total WooCommerce calculated */
					__( 'The till showed a total of %1$s; WooCommerce calculated %2$s.', 'shoptill' ),
					wc_price( self::number( $payload['expected_total'] ) ),
					wc_price( $due )
				);
			}
			foreach ( $problems as $problem ) {
				$order->add_order_note( $problem );
			}
			if ( '' !== $staff_note ) {
				self::staff_note( $order, $staff_note );
			}

			self::set_payments( $order, $payments );
			if ( $needs_review ) {
				$on_hold = true;
				$order->update_meta_data( self::META_NEEDS_REVIEW, 'yes' );
			}
			if ( ! $on_hold ) {
				$order->set_date_paid( $created_at ? $created_at : time() );
			}
			// Saved with the status. The two order stores write them in opposite orders, which create() allows for.
			$order->update_meta_data( self::META_CLIENT_ID, $client_id );
			$order->set_status(
				$on_hold ? 'on-hold' : self::paid_status( $order ),
				/* translators: %s: register name */
				sprintf( __( 'POS sale on %s.', 'shoptill' ), $register['name'] )
			);
			$order->save();
			self::record_idempotency( $client_id, $order->get_id(), 'done' );
			// The cost plugin's own stamping never sees a till order, which is created straight at its final status.
			Costs::stamp_items( $order );
			Fiscal::seal_order( $order, array( 'offline' => $offline ) );

			return wc_get_order( $order->get_id() );
		} finally {
			remove_action( 'woocommerce_new_order', $track_attempt, 5 );
		}
	}

	/**
	 * Delete an order the till's sale was refused as, handing back the coupon uses apply_coupon() counted.
	 */
	private static function discard( WC_Order $order ) {
		foreach ( $order->get_coupon_codes() as $code ) {
			$order->remove_coupon( $code );
		}
		$order->delete( true );
	}

	/**
	 * WooCommerce recalculates order tax from prices without tax, which can leave a tax-inclusive line a
	 * cent off its shelf price. Each line is split again from its price with tax, the way the cart does it.
	 */
	private static function keep_shelf_prices( WC_Order $order ) {
		if ( ! wc_tax_enabled() || ! $order->get_prices_include_tax() ) {
			return;
		}
		$decimals = wc_get_price_decimals();
		$per_line = 'yes' !== get_option( 'woocommerce_tax_round_at_subtotal' );
		foreach ( $order->get_items() as $item ) {
			if ( 'taxable' !== $item->get_tax_status() ) {
				continue;
			}
			$rates = WC_Tax::get_base_tax_rates( $item->get_tax_class() );
			$taxes = $item->get_taxes();
			$split = array();
			foreach ( array( 'subtotal', 'total' ) as $key ) {
				$gross         = round( (float) ( 'total' === $key ? $item->get_total() : $item->get_subtotal() ) + array_sum( $taxes[ $key ] ), $decimals );
				$tax           = WC_Tax::calc_tax( $gross, $rates, true );
				$tax           = $per_line ? array_map( 'wc_round_tax_total', $tax ) : $tax;
				$split[ $key ] = array( $gross - array_sum( $tax ), $tax );
			}
			$item->set_subtotal( $split['subtotal'][0] );
			$item->set_total( $split['total'][0] );
			$item->set_taxes(
				array(
					'subtotal' => $split['subtotal'][1],
					'total'    => $split['total'][1],
				)
			);
			$item->save();
		}
		$order->update_taxes();
		$order->calculate_totals( false );
	}

	/**
	 * WooCommerce recalculates a shipping line's tax with the shop's shipping tax class, which is not
	 * necessarily the rate the till charged. A delivery charge is taxed like everything else at the
	 * till: at the base rate for the standard class, from the price the shop's terms gave.
	 */
	private static function keep_delivery_price( WC_Order $order, $charge, $is_exempt = false, array $location = array() ) {
		if ( ! $charge ) {
			return;
		}
		$location           = $location ? $location : self::tax_location( array(), $order );
		$shipping_tax_class = self::shipping_tax_class( $order, $location );
		$rates              = WC_Tax::find_shipping_rates( $location + array( 'tax_class' => $shipping_tax_class ) );
		$decimals           = wc_get_price_decimals();
		$per_line           = 'yes' !== get_option( 'woocommerce_tax_round_at_subtotal' );

		foreach ( $order->get_items( 'shipping' ) as $item ) {
			if ( 'shoptill_delivery' !== $item->get_method_id() ) {
				continue;
			}
			if ( $is_exempt ) {
				$item->set_taxes(
					array(
						'total'    => array(),
						'subtotal' => array(),
					)
				);
				$ex = wc_tax_enabled() && $order->get_prices_include_tax()
					? $charge - array_sum( WC_Tax::calc_tax( $charge, $rates, true ) )
					: $charge;
				$item->set_total( $per_line ? round( $ex, $decimals ) : $ex );
			} elseif ( wc_tax_enabled() ) {
				$tax = WC_Tax::calc_tax( $charge, $rates, $order->get_prices_include_tax() );
				if ( $per_line ) {
					$tax = array_map( 'wc_round_tax_total', $tax );
				}
				$item->set_taxes(
					array(
						'total'    => $tax,
						'subtotal' => $tax,
					)
				);
				// With tax in the price, the charge is gross; keep ex unrounded when rounding at subtotal.
				$ex = $charge - array_sum( $tax );
				$item->set_total( $order->get_prices_include_tax() ? ( $per_line ? round( $ex, $decimals ) : $ex ) : $charge );
			} else {
				$item->set_total( $charge );
			}
			$item->save();
			break;
		}
		$order->update_taxes();
		$order->calculate_totals( false );
	}

	private static function register_day_closed( $day, $register_id ) {
		foreach ( (array) get_option( 'shoptill_closes_' . $day, array() ) as $close ) {
			if ( is_array( $close ) && ( $close['register_id'] ?? '' ) === $register_id ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Resolves the cashier who rang up the sale. Only managers may attribute an offline sync to another user.
	 */
	private static function cashier_id( array $payload, array &$problems ) {
		$current = get_current_user_id();
		$claimed = isset( $payload['cashier_id'] ) ? (int) $payload['cashier_id'] : 0;
		if ( ! $claimed || $claimed === $current || ! current_user_can( 'manage_woocommerce' ) ) {
			return $current;
		}
		$user = get_userdata( $claimed );
		if ( ! $user || ! user_can( $user, Plugin::CAP_USE ) ) {
			return $current;
		}
		/* translators: 1: cashier who took the sale, 2: user signed in when it synced */
		$problems[] = sprintf( __( 'Taken by %1$s, synced while %2$s was signed in.', 'shoptill' ), $user->display_name, wp_get_current_user()->display_name );
		return $claimed;
	}

	/**
	 * Whether the originating cashier may apply a per-sale tax exemption.
	 *
	 * @param int $user_id Originating cashier user ID.
	 * @return bool
	 */
	public static function may_exempt_tax( $user_id ) {
		$user = $user_id ? get_userdata( (int) $user_id ) : false;
		if ( ! $user ) {
			return false;
		}
		return user_can( $user, 'manage_woocommerce' )
			|| user_can( $user, Plugin::CAP_EXEMPT )
			|| (bool) apply_filters( 'shoptill_cashier_exempt_tax', false, (int) $user_id );
	}

	/**
	 * @return WC_Order_Item_Product[]|WP_Error
	 */
	private static function build_items( array $lines, $offline = false, array &$problems = array(), &$needs_review = false, $cashier_id = null ) {
		if ( ! $lines ) {
			return new WP_Error( 'shoptill_empty', __( 'The cart is empty.', 'shoptill' ), array( 'status' => 422 ) );
		}
		if ( $lines !== array_values( $lines ) ) {
			return new WP_Error( 'shoptill_line', __( 'Items must be sent as a list.', 'shoptill' ), array( 'status' => 422 ) );
		}
		foreach ( $lines as $line ) {
			if ( ! is_array( $line ) ) {
				return new WP_Error( 'shoptill_line', __( 'Every line must be an item.', 'shoptill' ), array( 'status' => 422 ) );
			}
			foreach ( array( 'qty', 'price', 'discount', 'cost' ) as $key ) {
				if ( ! array_key_exists( $key, $line ) || ( 'cost' === $key && '' === $line[ $key ] ) ) {
					continue;
				}
				if ( ! is_numeric( $line[ $key ] ) || ! is_finite( (float) $line[ $key ] ) || $line[ $key ] < 0 ) {
					return new WP_Error( 'shoptill_' . $key, __( 'Item quantities and amounts must be finite numbers, zero or more.', 'shoptill' ), array( 'status' => 422 ) );
				}
			}
		}

		$decimals     = wc_get_price_decimals();
		$tax_classes  = array_merge( array( '' ), WC_Tax::get_tax_class_slugs() );
		$items        = array();
		$stock_use    = array();
		// Product id => [ name, units ] for products sold individually, across all lines of the sale.
		$solo         = array();
		$cashier_id   = null === $cashier_id ? get_current_user_id() : (int) $cashier_id;
		$cashier_user = $cashier_id ? get_userdata( $cashier_id ) : false;

		// Evaluate all item, price, and cost privileges against the originating cashier, never the syncing manager.
		$may_price  = ( $cashier_user && user_can( $cashier_user, 'edit_products' ) ) || Settings::flag( 'cashier_prices' );
		$may_custom = $may_price || Settings::flag( 'cashier_custom_items', 'yes' );
		$may_costs  = Costs::active() && Costs::may_see( $cashier_id );
		if ( ! $may_price ) {
			foreach ( $lines as $priced ) {
				if ( isset( $priced['discount'] ) && self::number( $priced['discount'] ) > 0 ) {
					if ( ! $offline ) {
						return new WP_Error( 'shoptill_price', __( 'Only staff may change prices or give discounts.', 'shoptill' ), array( 'status' => 422 ) );
					}
					$needs_review = true;
					$problems[]   = __( 'Needs manager review: a discount was given by an account that may not change prices; the sale is kept on hold.', 'shoptill' );
					break;
				}
			}
		}
		foreach ( $lines as $line ) {
			$qty = wc_stock_amount( self::number( $line['qty'] ?? 0 ) );
			if ( $qty <= 0 ) {
				return new WP_Error( 'shoptill_qty', __( 'Every line needs a quantity above zero.', 'shoptill' ), array( 'status' => 422 ) );
			}

			$item        = new WC_Order_Item_Product();
			$untaxed     = false;
			$was_deleted = false;
			$item->set_quantity( $qty );
			// A cost the till froze when the sale was made, which only a staff catalogue ever carried.
			// Freezing one is the same privilege as seeing one, so a cashier's till cannot move margins.
			if ( $may_costs && array_key_exists( 'cost', $line ) ) {
				if ( '' !== $line['cost'] && ( ! is_numeric( $line['cost'] ) || $line['cost'] < 0 ) ) {
					return new WP_Error( 'shoptill_cost', __( 'The cost must be a number, zero or more.', 'shoptill' ), array( 'status' => 422 ) );
				}
				if ( '' !== $line['cost'] ) {
					Costs::freeze( $item, $line['cost'] );
				}
			}

			$product = empty( $line['product_id'] ) ? null : wc_get_product( (int) $line['product_id'] );
			$gone    = ! $product || $product->is_type( 'variable' );
			if ( ! empty( $line['product_id'] ) && ( $gone || ! Catalog::is_sellable( $product ) ) ) {
				if ( ! $offline ) {
					/* translators: %d: product ID */
					return new WP_Error( 'shoptill_product', sprintf( __( 'Product %d is not available.', 'shoptill' ), (int) $line['product_id'] ), array( 'status' => 422 ) );
				}
				if ( $gone ) {
					// Sold before it was deleted: keep the line and its money as a custom item.
					$product     = null;
					$was_deleted = true;
					/* translators: %d: product ID */
					$line   += array( 'name' => sprintf( __( 'Product #%d', 'shoptill' ), (int) $line['product_id'] ) );
					$untaxed = isset( $line['taxable'] ) && ! rest_sanitize_boolean( $line['taxable'] );
					/* translators: %s: product name */
					$problems[] = sprintf( __( '%s no longer exists, so it was recorded as a custom item.', 'shoptill' ), sanitize_text_field( $line['name'] ) );
				} else {
					/* translators: %s: product name */
					$problems[] = sprintf( __( '%s was taken off sale before this sale synced.', 'shoptill' ), $product->get_name() );
				}
			}

			if ( $product ) {
				if ( $product->managing_stock() || ! $product->is_in_stock() ) {
					$owner                   = $product->managing_stock() ? $product->get_stock_managed_by_id() : $product->get_id();
					$stock_use[ $owner ]     = isset( $stock_use[ $owner ] ) ? $stock_use[ $owner ] : array( $product, 0 );
					$stock_use[ $owner ][1] += $qty;
				}
				if ( $product->is_sold_individually() ) {
					$solo[ $product->get_id() ] = array( $product->get_name(), $qty + ( isset( $solo[ $product->get_id() ] ) ? $solo[ $product->get_id() ][1] : 0 ) );
				}

				$shelf    = (float) $product->get_price();
				$unit     = isset( $line['price'] ) ? max( 0, self::number( $line['price'] ) ) : $shelf;
				$subtotal = $product->is_taxable()
					? self::exclude_tax( $unit * $qty, $product->get_tax_class() )
					: $unit * $qty;
				$item->set_product( $product );
				$diff     = isset( $line['price'] ) ? abs( self::number( $line['price'] ) - $shelf ) : 0.0;
				$overrode = isset( $line['price'] ) && ( $diff > 0.5 * pow( 10, -$decimals ) || ( ! empty( $line['price_changed'] ) && $diff > 0 ) );
				if ( $overrode ) {
					$scan_code = isset( $line['scan_code'] ) ? Plugin::text( $line['scan_code'] ) : '';
					if ( '' !== $scan_code && empty( $line['price_changed'] ) && Catalog::is_variable_price( $product ) && self::valid_scale_price( $product, $scan_code, $unit, $decimals ) ) {
						$item->add_meta_data( '_shoptill_scale_code', sanitize_text_field( $scan_code ), true );
					} else {
						if ( ! $may_price ) {
							if ( ! $offline ) {
								return new WP_Error( 'shoptill_price', __( 'Only staff may change item prices.', 'shoptill' ), array( 'status' => 422 ) );
							}
							$needs_review = true;
							$problems[]   = sprintf(
								/* translators: %s: product name */
								__( 'Needs manager review: %s was sold at a changed price by an account that may not change prices; the sale is kept on hold.', 'shoptill' ),
								$product->get_name()
							);
						}
						$item->add_meta_data( '_shoptill_price_override', wc_format_decimal( $unit ), true );
					}
				}
			} else {
				if ( ! $was_deleted && ! $may_custom ) {
					if ( ! $offline ) {
						return new WP_Error( 'shoptill_custom_item', __( 'Only staff may add custom items.', 'shoptill' ), array( 'status' => 422 ) );
					}
					$needs_review = true;
					$problems[]   = __( 'Needs manager review: a custom item was added by an account that may not add custom items; the sale is kept on hold.', 'shoptill' );
				}
				$name      = isset( $line['name'] ) ? sanitize_text_field( $line['name'] ) : '';
				$tax_class = isset( $line['tax_class'] ) ? sanitize_title( Plugin::text( $line['tax_class'] ) ) : '';
				$untaxed   = $untaxed || ( isset( $line['taxable'] ) && ! rest_sanitize_boolean( $line['taxable'] ) );
				if ( '0' === $tax_class ) {
					$untaxed   = true;
					$tax_class = '';
				}
				if ( $offline && '' !== $name && ! in_array( $tax_class, $tax_classes, true ) ) {
					if ( ! $untaxed ) {
						/* translators: %s: item name */
						$problems[] = sprintf( __( 'The tax class on %s has since been removed, so it was taxed at the standard rate.', 'shoptill' ), $name );
					}
					$tax_class = '';
				}
				if ( '' === $name || ! in_array( $tax_class, $tax_classes, true ) ) {
					return new WP_Error( 'shoptill_custom_item', __( 'Custom items need a name and a valid tax class.', 'shoptill' ), array( 'status' => 422 ) );
				}
				$unit = isset( $line['price'] ) ? max( 0, self::number( $line['price'] ) ) : 0;
				if ( ! $was_deleted && $unit <= 0 && ! $may_price ) {
					if ( ! $offline ) {
						return new WP_Error( 'shoptill_price', __( 'Only staff may add zero-price custom items.', 'shoptill' ), array( 'status' => 422 ) );
					}
					$needs_review = true;
					$problems[]   = __( 'Needs manager review: a zero-price custom item was sold by an account that may not change prices; the sale is kept on hold.', 'shoptill' );
				}
				$subtotal = $untaxed ? $unit * $qty : self::exclude_tax( $unit * $qty, $tax_class );
				$item->set_name( $name );
				// With no product behind it the line counts as taxable, and tax class '0' is how WooCommerce skips one.
				$item->set_tax_class( $untaxed ? '0' : $tax_class );
			}

			$item->set_subtotal( $subtotal );
			$item->set_total( $subtotal );
			$items[] = $item;
		}

		// Checked per stock holder, so two lines of one product or variations sharing parent stock add up.
		foreach ( $stock_use as $use ) {
			list( $product, $qty ) = $use;
			// Stock held for online checkouts still being paid for is spoken for.
			if ( Settings::flag( 'allow_oversell', 'yes' ) || $product->backorders_allowed() || ( $product->managing_stock() && $product->get_stock_quantity() - wc_get_held_stock_quantity( $product ) >= $qty ) ) {
				continue;
			}
			if ( ! $offline ) {
				/* translators: %s: product name */
				return new WP_Error( 'shoptill_stock', sprintf( __( 'Not enough stock for %s.', 'shoptill' ), $product->get_name() ), array( 'status' => 422 ) );
			}
			/* translators: %s: product name */
			$problems[] = sprintf( __( 'Sold offline with more %s than was in stock.', 'shoptill' ), $product->get_name() );
		}

		// A client other than the till could put two of one on an order; the till itself already refuses.
		foreach ( $solo as $use ) {
			if ( $use[1] < 2 ) {
				continue;
			}
			if ( ! $offline ) {
				/* translators: %s: product name */
				return new WP_Error( 'shoptill_individual', sprintf( __( '%s is sold one at a time.', 'shoptill' ), $use[0] ), array( 'status' => 422 ) );
			}
			/* translators: %s: product name */
			$problems[] = sprintf( __( '%s is sold one at a time, so this sale has more than one of it.', 'shoptill' ), $use[0] );
		}

		return $items;
	}

	/**
	 * Manual discounts go on after coupons, the same order the till applies them in.
	 */
	private static function apply_line_discounts( WC_Order $order, array $items, array $lines ) {
		foreach ( $items as $index => $item ) {
			$discount = isset( $lines[ $index ]['discount'] ) ? max( 0, self::number( $lines[ $index ]['discount'] ) ) : 0;
			if ( ! $discount ) {
				continue;
			}
			if ( 'taxable' === $item->get_tax_status() ) {
				$discount = self::exclude_tax( $discount, $item->get_tax_class() );
			}
			$item->set_total( max( 0, (float) $item->get_total() - $discount ) );
			$item->add_meta_data( '_shoptill_discount', wc_format_decimal( $lines[ $index ]['discount'] ), true );
			$item->add_meta_data( '_shoptill_discount_ex_tax', wc_format_decimal( $discount, WC_ROUNDING_PRECISION ), true );
			$item->save();
		}
	}

	/**
	 * Strip tax from an amount entered in the shop's price terms. Unrounded, like wc_get_price_excluding_tax().
	 */
	private static function exclude_tax( $amount, $tax_class, $shipping = false, array $location = array() ) {
		if ( ! wc_tax_enabled() || ! wc_prices_include_tax() ) {
			return $amount;
		}
		$location = $location ? $location : self::base_location();
		if ( $shipping ) {
			$rates = WC_Tax::find_shipping_rates( $location + array( 'tax_class' => $tax_class ) );
		} else {
			$rates = $location === self::base_location()
				? WC_Tax::get_base_tax_rates( $tax_class )
				: WC_Tax::find_rates( $location + array( 'tax_class' => $tax_class ) );
		}
		return $amount - array_sum( WC_Tax::calc_tax( $amount, $rates, true ) );
	}

	/**
	 * Resolves WooCommerce's shipping tax class for an order at the active tax location.
	 */
	private static function shipping_tax_class( WC_Order $order, array $location = array() ) {
		$configured = (string) get_option( 'woocommerce_shipping_tax_class', 'inherit' );
		if ( 'inherit' !== $configured ) {
			return $configured;
		}
		$found = array();
		foreach ( $order->get_items() as $item ) {
			if ( 'taxable' === $item->get_tax_status() ) {
				$found[] = $item->get_tax_class();
			}
		}
		$found = array_values( array_unique( $found ) );
		if ( ! $found ) {
			return '';
		}
		$location = $location ? $location : self::tax_location( array(), $order );
		if ( in_array( '', $found, true ) && WC_Tax::find_shipping_rates( $location + array( 'tax_class' => '' ) ) ) {
			return '';
		}
		foreach ( array_merge( array( '' ), WC_Tax::get_tax_class_slugs() ) as $candidate ) {
			if ( in_array( $candidate, $found, true ) && WC_Tax::find_shipping_rates( $location + array( 'tax_class' => $candidate ) ) ) {
				return $candidate;
			}
		}
		return $found[0];
	}

	/**
	 * Whether a WooCommerce customer is VAT/tax-exempt.
	 */
	public static function is_customer_vat_exempt( \WC_Customer $customer ) {
		return 'yes' === $customer->get_meta( 'is_vat_exempt' ) || (bool) $customer->get_is_vat_exempt();
	}

	/**
	 * Resolves customer and per-sale tax exemption with capability checks.
	 *
	 * @return array{exempt: bool, reason: string, certificate: string}|WP_Error
	 */
	private static function resolve_tax_exempt( array $payload, $customer, $cashier_id, $offline, array &$problems, &$needs_review ) {
		$customer_exempt = $customer instanceof \WC_Customer && self::is_customer_vat_exempt( $customer );
		$raw             = $payload['tax_exempt'] ?? null;
		$requested       = null;
		$reason          = '';
		$certificate     = '';
		if ( is_array( $raw ) ) {
			$requested   = ! empty( $raw['exempt'] );
			$reason      = sanitize_text_field( Plugin::text( $raw['reason'] ?? '' ) );
			$certificate = sanitize_text_field( Plugin::text( $raw['certificate'] ?? '' ) );
		} elseif ( null !== $raw ) {
			$requested = rest_sanitize_boolean( $raw );
		}

		if ( true === $requested && ! $customer_exempt && ! self::may_exempt_tax( $cashier_id ) ) {
			if ( ! $offline ) {
				return new WP_Error( 'shoptill_tax_exempt', __( 'Only authorized staff may apply a per-sale tax exemption.', 'shoptill' ), array( 'status' => 403 ) );
			}
			$needs_review = true;
			$problems[]   = __( 'Needs manager review: a tax exemption was applied offline by an account without tax-exempt permission; the sale is kept on hold.', 'shoptill' );
		}

		$exempt = null !== $requested ? $requested : $customer_exempt;
		return array(
			'exempt'      => (bool) $exempt,
			'reason'      => $reason,
			'certificate' => $certificate,
		);
	}

	private static function valid_gs1_check_digit( $digits ) {
		$len = strlen( $digits );
		if ( $len < 8 || ! ctype_digit( $digits ) ) {
			return false;
		}
		$sum = 0;
		for ( $i = $len - 2; $i >= 0; --$i ) {
			$weight = ( 0 === ( $len - 2 - $i ) % 2 ) ? 3 : 1;
			$sum   += (int) $digits[ $i ] * $weight;
		}
		return ( 10 - ( $sum % 10 ) ) % 10 === (int) $digits[ $len - 1 ];
	}

	private static function valid_scale_price( \WC_Product $product, $scan_code, $unit_price, $decimals ) {
		$code = preg_replace( '/\s+/', '', (string) $scan_code );
		if ( ! preg_match( '/^\d{12,13}$/', $code ) || ! self::valid_gs1_check_digit( $code ) ) {
			return false;
		}
		$default_rules = array(
			array(
				'prefixes'    => array( '29' ),
				'format'      => 'ean13',
				'pluStart'    => 2,
				'pluLength'   => 5,
				'valueStart'  => 7,
				'valueLength' => 5,
				'kind'        => 'price',
				'divisor'     => pow( 10, $decimals ),
			),
		);
		$rules = (array) apply_filters( 'shoptill_scale_barcode_rules', $default_rules, $decimals );
		$sku   = strtolower( trim( (string) $product->get_sku() ) );
		$gtin  = method_exists( $product, 'get_global_unique_id' ) ? trim( (string) $product->get_global_unique_id() ) : '';

		foreach ( $rules as $rule ) {
			if ( ! is_array( $rule ) || 'price' !== ( $rule['kind'] ?? '' ) ) {
				continue;
			}
			$format = $rule['format'] ?? 'ean13';
			if ( ( 'ean13' === $format && 13 !== strlen( $code ) ) || ( 'upca' === $format && 12 !== strlen( $code ) && 13 !== strlen( $code ) ) ) {
				continue;
			}
			$matched_prefix = false;
			foreach ( (array) ( $rule['prefixes'] ?? array() ) as $prefix ) {
				if ( '' !== (string) $prefix && 0 === strpos( $code, (string) $prefix ) ) {
					$matched_prefix = true;
					break;
				}
			}
			if ( ! $matched_prefix ) {
				continue;
			}
			$plu_start = (int) ( $rule['pluStart'] ?? 2 );
			$plu_len   = (int) ( $rule['pluLength'] ?? 5 );
			$val_start = (int) ( $rule['valueStart'] ?? 7 );
			$val_len   = (int) ( $rule['valueLength'] ?? 5 );
			$divisor   = (float) ( $rule['divisor'] ?? pow( 10, $decimals ) );
			if ( $divisor <= 0 || $val_start + $val_len >= strlen( $code ) ) {
				continue;
			}
			$plu = substr( $code, $plu_start, $plu_len );
			if ( '' !== $sku || '' !== $gtin ) {
				$plu_norm   = ltrim( $plu, '0' );
				$sku_match  = '' !== $sku && ( strtolower( $plu ) === $sku || ( '' !== $plu_norm && ltrim( $sku, '0' ) === $plu_norm ) );
				$gtin_match = '' !== $gtin && ( $plu === $gtin || ( '' !== $plu_norm && ltrim( $gtin, '0' ) === $plu_norm ) || substr( $gtin, $plu_start, $plu_len ) === $plu );
				if ( ! $sku_match && ! $gtin_match ) {
					continue;
				}
			}
			$embedded = (float) substr( $code, $val_start, $val_len ) / $divisor;
			if ( $unit_price > 0 && abs( $embedded - $unit_price ) <= 0.5 * pow( 10, -$decimals ) ) {
				return true;
			}
		}
		return false;
	}

	private static function set_customer( WC_Order $order, $customer_id ) {
		if ( ! $customer_id ) {
			return null;
		}
		$customer = new \WC_Customer( $customer_id );
		if ( ! $customer->get_id() || ! Rest::only_customer( get_userdata( $customer->get_id() ) ) ) {
			return null;
		}
		// Contact details only. Address fields would move the tax location away from the shop.
		$order->set_customer_id( $customer->get_id() );
		$order->set_billing_first_name( $customer->get_billing_first_name() ? $customer->get_billing_first_name() : $customer->get_first_name() );
		$order->set_billing_last_name( $customer->get_billing_last_name() ? $customer->get_billing_last_name() : $customer->get_last_name() );
		$order->set_billing_company( $customer->get_billing_company() );
		$order->set_billing_email( $customer->get_billing_email() ? $customer->get_billing_email() : $customer->get_email() );
		$order->set_billing_phone( $customer->get_billing_phone() );
		$tax_id = (string) $customer->get_meta( Rest::tax_id_meta_key() );
		if ( '' !== $tax_id ) {
			$order->update_meta_data( Rest::tax_id_meta_key(), $tax_id );
		}
		return $customer;
	}

	private static function coupon_codes( array $payload ) {
		$codes = isset( $payload['coupons'] ) ? array_filter( (array) $payload['coupons'], 'is_string' ) : array();
		return array_values( array_unique( array_filter( array_map( 'wc_format_coupon_code', $codes ) ) ) );
	}

	/**
	 * A number from the request, and 0 for anything else: PHP casts an array to 1.
	 */
	private static function number( $value ) {
		return is_numeric( $value ) && is_finite( (float) $value ) ? (float) $value : 0.0;
	}

	private static function sanitize_payments( array $payments, $late = false ) {
		// A method switched off after an offline sale was taken still has to be recorded.
		$methods = $late ? Settings::payment_methods() + Settings::method_labels() : Settings::payment_methods();
		$clean   = array();
		foreach ( $payments as $payment ) {
			if ( ! is_array( $payment ) || ! isset( $payment['amount'] ) || ! is_numeric( $payment['amount'] ) || ! is_finite( (float) $payment['amount'] ) ) {
				return new WP_Error( 'shoptill_payment', __( 'Every payment needs a finite amount.', 'shoptill' ), array( 'status' => 422 ) );
			}
			$method = isset( $payment['method'] ) ? sanitize_key( $payment['method'] ) : '';
			$amount = (float) wc_format_decimal( self::number( $payment['amount'] ?? 0 ), wc_get_price_decimals() );
			if ( ! isset( $methods[ $method ] ) || $amount <= 0 ) {
				return new WP_Error( 'shoptill_payment', __( 'Unknown payment method or empty amount.', 'shoptill' ), array( 'status' => 422 ) );
			}
			$row = array(
				'method' => $method,
				'label'  => $methods[ $method ],
				'amount' => $amount,
			);
			if ( 'cash' === $method && isset( $payment['tendered'] ) ) {
				$row['tendered'] = (float) wc_format_decimal( max( $amount, self::number( $payment['tendered'] ) ), wc_get_price_decimals() );
				$row['change']   = (float) wc_format_decimal( $row['tendered'] - $amount, wc_get_price_decimals() );
			}
			if ( ! empty( $payment['reference'] ) ) {
				$row['reference'] = sanitize_text_field( $payment['reference'] );
			}
			foreach ( array( 'terminal_tip', 'surcharge' ) as $extra_key ) {
				if ( array_key_exists( $extra_key, $payment ) && '' !== $payment[ $extra_key ] && null !== $payment[ $extra_key ] ) {
					if ( ! is_numeric( $payment[ $extra_key ] ) || ! is_finite( (float) $payment[ $extra_key ] ) || (float) $payment[ $extra_key ] < 0 ) {
						return new WP_Error( 'shoptill_payment', __( 'Terminal tip and surcharge must be zero or positive numbers.', 'shoptill' ), array( 'status' => 422 ) );
					}
					$extra_val = (float) wc_format_decimal( self::number( $payment[ $extra_key ] ), wc_get_price_decimals() );
					if ( $extra_val > 0 ) {
						$row[ $extra_key ] = $extra_val;
					}
				}
			}
			$clean[] = $row;
		}
		// An empty list is fine here: the underpayment check refuses it unless nothing is due.
		return $clean;
	}

	private static function set_payments( WC_Order $order, array $payments ) {
		$order->update_meta_data( self::META_PAYMENTS, $payments );
		// A web order keeps the checkout method it was placed with.
		if ( ! Plugin::is_pos_order( $order ) ) {
			return;
		}
		if ( ! $payments ) {
			if ( (float) $order->get_meta( self::META_EXCHANGE_CREDIT ) > 0 ) {
				$order->set_payment_method( 'shoptill_exchange' );
				$order->set_payment_method_title( __( 'Exchange credit', 'shoptill' ) );
				return;
			}
			$order->set_payment_method( 'shoptill_none' );
			$order->set_payment_method_title( (float) $order->get_total() > 0 ? __( 'On account', 'shoptill' ) : __( 'Nothing to pay', 'shoptill' ) );
			return;
		}
		if ( 1 === count( $payments ) ) {
			$order->set_payment_method( 'shoptill_' . $payments[0]['method'] );
			$order->set_payment_method_title( $payments[0]['label'] );
			if ( ! empty( $payments[0]['reference'] ) ) {
				$order->set_transaction_id( $payments[0]['reference'] );
			}
			return;
		}
		$order->set_payment_method( 'shoptill_split' );
		$order->set_payment_method_title(
			sprintf(
				/* translators: %s: list of payment methods and amounts */
				__( 'Split: %s', 'shoptill' ),
				implode(
					', ',
					array_map(
						static function ( $p ) {
							return $p['label'] . ' ' . wc_format_decimal( $p['amount'], wc_get_price_decimals() );
						},
						$payments
					)
				)
			)
		);
	}

	public static function base_location() {
		return array(
			'country'  => WC()->countries->get_base_country(),
			'state'    => WC()->countries->get_base_state(),
			'postcode' => WC()->countries->get_base_postcode(),
			'city'     => WC()->countries->get_base_city(),
		);
	}

	/**
	 * Resolves store base currency with optional lock filter against multi-currency switchers.
	 */
	public static function base_currency() {
		return sanitize_text_field( (string) apply_filters( 'shoptill_base_currency', get_woocommerce_currency() ) );
	}

	/**
	 * Resolves tax location for POS orders: store base, optional destination delivery tax, and shoptill_tax_location filter.
	 *
	 * @param array<string, mixed>      $payload  Optional request payload.
	 * @param \WC_Abstract_Order|null   $order    Optional order instance.
	 * @param array<string, mixed>|null $register Optional register array.
	 * @return array{country: string, state: string, postcode: string, city: string}
	 */
	public static function tax_location( array $payload = array(), $order = null, $register = null ) {
		$base     = self::base_location();
		$location = $base;
		if ( null === $register && $order instanceof \WC_Abstract_Order ) {
			$meta_reg = $order->get_meta( self::META_REGISTER );
			if ( is_array( $meta_reg ) ) {
				$register = $meta_reg;
			}
		}
		if ( Settings::flag( 'destination_tax' ) ) {
			$fulfil = isset( $payload['fulfil'] ) ? sanitize_key( Plugin::text( $payload['fulfil'] ) ) : ( $order instanceof \WC_Abstract_Order ? (string) $order->get_meta( self::META_FULFIL ) : '' );
			if ( 'deliver' === $fulfil ) {
				$addr = null;
				foreach ( array( 'ship_to', 'delivery_address' ) as $addr_key ) {
					if ( ! empty( $payload[ $addr_key ] ) && is_array( $payload[ $addr_key ] ) && ! empty( $payload[ $addr_key ]['country'] ) ) {
						$addr = $payload[ $addr_key ];
						break;
					}
				}
				if ( null !== $addr ) {
					$location = array(
						'country'  => sanitize_text_field( Plugin::text( $addr['country'] ?? '' ) ),
						'state'    => sanitize_text_field( Plugin::text( $addr['state'] ?? '' ) ),
						'postcode' => sanitize_text_field( Plugin::text( $addr['postcode'] ?? '' ) ),
						'city'     => sanitize_text_field( Plugin::text( $addr['city'] ?? '' ) ),
					);
				} elseif ( $order instanceof WC_Order && '' !== (string) $order->get_shipping_country() ) {
					$location = array(
						'country'  => (string) $order->get_shipping_country(),
						'state'    => (string) $order->get_shipping_state(),
						'postcode' => (string) $order->get_shipping_postcode(),
						'city'     => (string) $order->get_shipping_city(),
					);
				}
			}
		}
		$filtered = apply_filters( 'shoptill_tax_location', $location, $register, $order, $payload );
		if ( ! is_array( $filtered ) || empty( $filtered['country'] ) ) {
			return $location;
		}
		return array(
			'country'  => sanitize_text_field( (string) ( $filtered['country'] ?? $base['country'] ) ),
			'state'    => sanitize_text_field( (string) ( $filtered['state'] ?? '' ) ),
			'postcode' => sanitize_text_field( (string) ( $filtered['postcode'] ?? '' ) ),
			'city'     => sanitize_text_field( (string) ( $filtered['city'] ?? '' ) ),
		);
	}

	private static function add_fee_item( WC_Order $order, $name, $amount, $tax_status, $tax_class, $meta_key ) {
		$fee = new \WC_Order_Item_Fee();
		$fee->set_name( $name );
		$fee->set_amount( $amount );
		$fee->set_total( $amount );
		$fee->set_tax_status( $tax_status );
		if ( 'taxable' === $tax_status && '' !== $tax_class ) {
			$fee->set_tax_class( $tax_class );
		}
		$fee->update_meta_data( $meta_key, 'yes' );
		$order->add_item( $fee );
	}

	private static function add_payment_fees( WC_Order $order, array $payments, $decimals ) {
		$terminal_tip = 0.0;
		$surcharge    = 0.0;
		foreach ( $payments as $p ) {
			$terminal_tip += (float) ( $p['terminal_tip'] ?? 0 );
			$surcharge    += (float) ( $p['surcharge'] ?? 0 );
		}
		$terminal_tip = round( $terminal_tip, $decimals );
		$surcharge    = round( $surcharge, $decimals );
		$added        = false;
		if ( $terminal_tip > 0 ) {
			self::add_fee_item( $order, __( 'Terminal tip', 'shoptill' ), $terminal_tip, 'none', '', self::META_TERMINAL_TIP );
			$added = true;
		}
		if ( $surcharge > 0 ) {
			$tax_class  = sanitize_text_field( (string) apply_filters( 'shoptill_surcharge_tax_class', 'none', $order, $payments ) );
			$tax_status = 'none' === $tax_class ? 'none' : 'taxable';
			self::add_fee_item( $order, __( 'Payment surcharge', 'shoptill' ), $surcharge, $tax_status, 'none' === $tax_class ? '' : $tax_class, self::META_SURCHARGE );
			$added = true;
		}
		return $added;
	}

	/**
	 * Allocates the next monotonic sequence number for a sequence key.
	 *
	 * @param string $seq_key Sequence identifier.
	 * @param string $prefix  Optional string prefix.
	 * @return string
	 */
	private static function next_sequence( $seq_key, $prefix = '' ) {
		$seq_key = substr( sanitize_key( $seq_key ), 0, 128 );
		return Locks::with_keys(
			array( 'seq_' . $seq_key ),
			static function () use ( $seq_key, $prefix ) {
				$num       = Schema::allocate_sequence_val( $seq_key );
				$formatted = $prefix . str_pad( (string) $num, 6, '0', STR_PAD_LEFT );
				return (string) apply_filters( 'shoptill_format_credit_note_number', $formatted, $num, $seq_key );
			}
		);
	}

	/**
	 * Builds validated WooCommerce refund line items and total from payload lines.
	 *
	 * @return array{line_items: array, amount: float}|WP_Error
	 */
	private static function build_refund_lines( WC_Order $order, array $raw_lines, $decimals ) {
		$line_items = array();
		$amount     = 0.0;
		$wanted     = array();
		foreach ( $raw_lines as $line ) {
			if ( ! is_array( $line ) ) {
				return new WP_Error( 'shoptill_refund_line', __( 'Invalid refund line.', 'shoptill' ), array( 'status' => 422 ) );
			}
			$item_id            = (int) ( $line['item_id'] ?? 0 );
			$wanted[ $item_id ] = ( $wanted[ $item_id ] ?? 0 ) + wc_stock_amount( self::number( $line['qty'] ?? 0 ) );
		}

		foreach ( $wanted as $item_id => $qty ) {
			$item = $order->get_item( $item_id );
			if ( ! $item instanceof WC_Order_Item_Product || $item->get_order_id() !== $order->get_id() || $qty <= 0 ) {
				return new WP_Error( 'shoptill_refund_line', __( 'Invalid refund line.', 'shoptill' ), array( 'status' => 422 ) );
			}
			$refundable = $item->get_quantity() + $order->get_qty_refunded_for_item( $item->get_id() );
			if ( $qty > $refundable ) {
				/* translators: 1: remaining refundable quantity, 2: item name */
				return new WP_Error( 'shoptill_refund_qty', sprintf( __( 'Only %1$s of %2$s can still be refunded.', 'shoptill' ), $refundable, $item->get_name() ), array( 'status' => 422 ) );
			}

			$last       = $qty >= $refundable;
			$share      = $qty / $item->get_quantity();
			$line_total = $last ? (float) $item->get_total() - $order->get_total_refunded_for_item( $item_id ) : (float) $item->get_total() * $share;
			$line_total = round( $line_total, $decimals );
			$line_taxes = array();
			$taxes      = $item->get_taxes();
			foreach ( (array) ( $taxes['total'] ?? array() ) as $rate_id => $tax ) {
				$tax                    = $last ? (float) $tax - $order->get_tax_refunded_for_item( $item_id, $rate_id ) : (float) $tax * $share;
				$line_taxes[ $rate_id ] = round( $tax, $decimals );
			}

			$line_items[ $item->get_id() ] = array(
				'qty'          => $qty,
				'refund_total' => $line_total,
				'refund_tax'   => $line_taxes,
			);
			$amount                       += $line_total + array_sum( $line_taxes );
		}

		return array(
			'line_items' => $line_items,
			'amount'     => $amount,
		);
	}

	/**
	 * Validates single or split-tender refund payment legs and enforces the card-to-cash refund cap for cashiers.
	 *
	 * @return array{legs: array, method: string}|WP_Error
	 */
	private static function resolve_refund_payments( WC_Order $order, array $payload, $paid_back, array $methods, $decimals ) {
		if ( $paid_back <= 0 ) {
			return array(
				'legs'   => array(),
				'method' => '',
			);
		}
		$legs    = array();
		$raw_legs = ! empty( $payload['payments'] ) && is_array( $payload['payments'] )
			? $payload['payments']
			: ( ! empty( $payload['refund_payments'] ) && is_array( $payload['refund_payments'] ) ? $payload['refund_payments'] : null );

		if ( null !== $raw_legs ) {
			foreach ( $raw_legs as $leg ) {
				if ( ! is_array( $leg ) ) {
					return new WP_Error( 'shoptill_refund_method', __( 'Invalid refund payment.', 'shoptill' ), array( 'status' => 422 ) );
				}
				$m   = isset( $leg['method'] ) ? sanitize_key( $leg['method'] ) : '';
				$amt = round( self::number( $leg['amount'] ?? 0 ), $decimals );
				if ( ! isset( $methods[ $m ] ) || $amt <= 0 ) {
					return new WP_Error( 'shoptill_refund_method', __( 'Choose how the money goes back.', 'shoptill' ), array( 'status' => 422 ) );
				}
				$legs[] = array(
					'method' => $m,
					'label'  => $methods[ $m ],
					'amount' => $amt,
				);
			}
			if ( ! $legs || abs( array_sum( wp_list_pluck( $legs, 'amount' ) ) - $paid_back ) > self::tolerance( $order ) ) {
				return new WP_Error( 'shoptill_refund_amount', __( 'Refund payments must match the refund total.', 'shoptill' ), array( 'status' => 422 ) );
			}
		} else {
			$method = isset( $payload['method'] ) ? sanitize_key( $payload['method'] ) : '';
			if ( ! isset( $methods[ $method ] ) ) {
				return new WP_Error( 'shoptill_refund_method', __( 'Choose how the money goes back.', 'shoptill' ), array( 'status' => 422 ) );
			}
			$legs[] = array(
				'method' => $method,
				'label'  => $methods[ $method ],
				'amount' => $paid_back,
			);
		}

		// Card-to-cash refund cap for non-managers: cash refunded cannot exceed original cash paid.
		$new_cash = 0.0;
		foreach ( $legs as $leg ) {
			if ( 'cash' === $leg['method'] ) {
				$new_cash += $leg['amount'];
			}
		}
		if ( $new_cash > 0 && ! current_user_can( 'manage_woocommerce' ) ) {
			$orig_cash = 0.0;
			foreach ( self::payments( $order ) as $p ) {
				if ( 'cash' === ( $p['method'] ?? '' ) ) {
					$orig_cash += (float) $p['amount'];
				}
			}
			$prior_cash = 0.0;
			foreach ( $order->get_refunds() as $prior ) {
				$prior_legs = $prior->get_meta( self::META_REFUND_PAYMENTS );
				if ( is_array( $prior_legs ) && $prior_legs ) {
					foreach ( $prior_legs as $pl ) {
						if ( 'cash' === ( $pl['method'] ?? '' ) ) {
							$prior_cash += (float) $pl['amount'];
						}
					}
				} elseif ( 'cash' === $prior->get_meta( self::META_REFUND_BY ) ) {
					$prior_cash += max( 0.0, (float) $prior->get_amount() - self::off_owed( $prior ) );
				}
			}
			if ( $prior_cash + $new_cash > $orig_cash + self::tolerance( $order ) ) {
				return new WP_Error( 'shoptill_refund_method', __( 'Cash refunds cannot exceed the cash paid on this order.', 'shoptill' ), array( 'status' => 422 ) );
			}
		}

		$summary_method = count( $legs ) > 1 ? 'split' : $legs[0]['method'];
		return array(
			'legs'   => $legs,
			'method' => $summary_method,
		);
	}

	/**
	 * Credit note summary payload for a refund.
	 */
	public static function credit_note_payload( WC_Order_Refund $refund, WC_Order $order ) {
		$legs = $refund->get_meta( self::META_REFUND_PAYMENTS );
		if ( ! is_array( $legs ) ) {
			$method = (string) $refund->get_meta( self::META_REFUND_BY );
			$legs   = '' !== $method ? array( array( 'method' => $method, 'amount' => (float) $refund->get_amount() ) ) : array();
		}
		$number = (string) $refund->get_meta( self::META_CREDIT_NOTE );
		return array(
			'number'     => '' !== $number ? $number : (string) $refund->get_id(),
			'order_id'   => $order->get_id(),
			'refund_id'  => $refund->get_id(),
			'reason'     => (string) $refund->get_reason(),
			'total'      => (float) $refund->get_amount(),
			'tax_total'  => abs( (float) $refund->get_total_tax() ),
			'payments'   => $legs,
			'created_at' => $refund->get_date_created() ? $refund->get_date_created()->getTimestamp() : time(),
		);
	}

	/**
	 * Refund whole lines by quantity, or a plain amount when no lines are given.
	 *
	 * @param WC_Order $order   The order.
	 * @param array    $payload { lines|items: [{item_id, qty}], amount?, payments?, restock, reason, method }.
	 */
	public static function refund( WC_Order $order, array $payload ) {
		$decimals  = wc_get_price_decimals();
		$raw_lines = isset( $payload['lines'] ) ? (array) $payload['lines'] : ( isset( $payload['items'] ) ? (array) $payload['items'] : array() );
		$built     = self::build_refund_lines( $order, $raw_lines, $decimals );
		if ( is_wp_error( $built ) ) {
			return $built;
		}
		$line_items = $built['line_items'];
		$amount     = $built['amount'];

		if ( ! $line_items ) {
			$amount = self::number( $payload['amount'] ?? 0 );
		} else {
			if ( isset( $payload['shipping'] ) && is_numeric( $payload['shipping'] ) && (float) $payload['shipping'] > 0 ) {
				$amount += round( (float) $payload['shipping'], $decimals );
			}
			if ( isset( $payload['fees'] ) && is_numeric( $payload['fees'] ) && (float) $payload['fees'] > 0 ) {
				$amount += round( (float) $payload['fees'], $decimals );
			}
			// Money already refunded by amount may have covered these items, and they still come back.
			// The lines are scaled to what goes back, so the refunded tax and per-item totals match it.
			$full   = $amount;
			$amount = min( $amount, (float) $order->get_remaining_refund_amount() );
			if ( $full > 0 && $amount < $full ) {
				foreach ( $line_items as &$refund_line ) {
					$refund_line['refund_total'] = round( $refund_line['refund_total'] * $amount / $full, $decimals );
					$refund_line['refund_tax']   = array_map(
						static function ( $tax ) use ( $amount, $full, $decimals ) {
							return round( $tax * $amount / $full, $decimals );
						},
						$refund_line['refund_tax']
					);
				}
				unset( $refund_line );
			}
		}
		$amount = round( $amount, $decimals );
		// Zero is fine when items come back: a free item still goes back in stock.
		if ( $amount < 0 || ( ! $line_items && ! $amount ) || $amount > (float) $order->get_remaining_refund_amount() + 0.1 * pow( 10, -$decimals ) ) {
			return new WP_Error( 'shoptill_refund_amount', __( 'Refund amount is zero or more than is left to refund.', 'shoptill' ), array( 'status' => 422 ) );
		}

		// Goods returned before they were paid for come off the debt first; only the rest is money back.
		$owed      = self::owed( $order );
		$off_owed  = min( $amount, $owed );
		$paid_back = round( $amount - $off_owed, $decimals );
		$methods   = Settings::payment_methods();
		$resolved  = self::resolve_refund_payments( $order, $payload, $paid_back, $methods, $decimals );
		if ( is_wp_error( $resolved ) ) {
			return $resolved;
		}
		$legs     = $resolved['legs'];
		$method   = $resolved['method'];
		$register = Settings::register( isset( $payload['register_id'] ) ? Plugin::text( $payload['register_id'] ) : '' );
		if ( ! $register ) {
			return new WP_Error( 'shoptill_register', __( 'Unknown register.', 'shoptill' ), array( 'status' => 422 ) );
		}

		$cn_number = self::next_sequence( 'credit_note_' . $register['id'], 'CN-' );
		if ( is_wp_error( $cn_number ) ) {
			return $cn_number;
		}

		// Saved with the refund's first save, which WooCommerce makes well before its refund hooks, so a
		// request that dies after it happens once and reports where it was made, and one that dies
		// before it happens on the retry.
		$meta     = array_filter(
			array(
				self::META_REQUEST         => isset( $payload['request_id'] ) ? sanitize_key( $payload['request_id'] ) : '',
				self::META_OFF_OWED        => $off_owed > 0 ? $off_owed : null,
				self::META_REFUND_BY       => $paid_back > 0 ? $method : null,
				self::META_REFUND_PAYMENTS => $legs ? $legs : null,
				self::META_CREDIT_NOTE     => $cn_number,
				self::META_REGISTER        => $register,
				self::META_CASHIER         => get_current_user_id(),
			)
		);
		$refund = self::create_refund_record(
			$order,
			$amount,
			isset( $payload['reason'] ) ? sanitize_text_field( $payload['reason'] ) : '',
			$line_items,
			! empty( $payload['restock'] ),
			$meta
		);
		if ( is_wp_error( $refund ) ) {
			return $refund;
		}
		Fiscal::seal_refund( $refund, $order, $cn_number );

		if ( $off_owed > 0 ) {
			/* translators: %s: amount */
			$order->add_order_note( sprintf( __( '%s of the refund came off what the customer owed.', 'shoptill' ), wc_price( $off_owed ) ) );
		}
		if ( $paid_back > 0 ) {
			$label = 'split' === $method
				? implode(
					', ',
					array_map(
						static function ( $l ) use ( $decimals ) {
							return $l['label'] . ' ' . wc_format_decimal( $l['amount'], $decimals );
						},
						$legs
					)
				)
				: $methods[ $method ];
			/* translators: 1: amount, 2: payment method */
			$order->add_order_note( sprintf( __( 'Refunded %1$s at the till by %2$s.', 'shoptill' ), wc_price( $paid_back ), $label ) );
		}

		self::settle_if_cleared( wc_get_order( $order->get_id() ) );
		return $refund;
	}

	private static function create_refund_record( WC_Order $order, $amount, $reason, array $line_items, $restock, array $meta ) {
		$order_id = $order->get_id();
		$tag      = static function ( $refund ) use ( $meta, $order_id ) {
			if ( ! $refund->get_id() && $refund->get_parent_id() === $order_id ) {
				foreach ( $meta as $key => $value ) {
					$refund->update_meta_data( $key, $value );
				}
			}
		};
		add_action( 'woocommerce_before_order_refund_object_save', $tag );
		try {
			return wc_create_refund(
				array(
					'order_id'       => $order_id,
					'amount'         => $amount,
					'reason'         => $reason,
					'line_items'     => $line_items,
					'refund_payment' => false,
					'restock_items'  => (bool) $restock,
				)
			);
		} finally {
			remove_action( 'woocommerce_before_order_refund_object_save', $tag );
		}
	}

	/**
	 * Atomic item return + replacement order under per-order and sorted per-SKU locks (never global shoptill_stock).
	 */
	public static function exchange_order( $order_id, array $payload ) {
		$order_id     = (int) $order_id;
		$return_items = isset( $payload['return_items'] ) ? (array) $payload['return_items'] : array();
		$new_lines    = isset( $payload['new_lines'] ) ? (array) $payload['new_lines'] : array();
		if ( ! $return_items || ! $new_lines ) {
			return new WP_Error( 'shoptill_exchange', __( 'An exchange needs returned items and replacement items.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$client_id = isset( $payload['client_id'] ) ? sanitize_text_field( $payload['client_id'] ) : '';
		if ( '' !== $client_id && ! preg_match( '/^[A-Za-z0-9-]{8,64}$/', $client_id ) ) {
			return new WP_Error( 'shoptill_client_id', __( 'Missing or malformed client_id.', 'shoptill' ), array( 'status' => 400 ) );
		}

		$locks              = array( 'shoptill_order_' . $order_id );
		$locked_product_ids = array();
		if ( '' !== $client_id ) {
			$locks[] = 'client_' . md5( 'ex_' . $client_id );
		}
		if ( ! Settings::flag( 'allow_oversell', 'yes' ) ) {
			foreach ( $new_lines as $line ) {
				if ( is_array( $line ) && ! empty( $line['product_id'] ) ) {
					$pid                  = (int) $line['product_id'];
					$prod                 = wc_get_product( $pid );
					$sid                  = $prod ? ( $prod->managing_stock() ? $prod->get_stock_managed_by_id() : $prod->get_id() ) : $pid;
					$locks[]              = 'stock_' . $sid;
					$locked_product_ids[] = $pid;
					$locked_product_ids[] = $sid;
				}
			}
		}
		$locked_product_ids = array_values( array_unique( array_filter( $locked_product_ids ) ) );

		return Locks::with_keys(
			$locks,
			static function () use ( $order_id, $payload, $return_items, $new_lines, $client_id, $locked_product_ids ) {
				foreach ( $locked_product_ids as $pid ) {
					Catalog::clear_product_cache_id( $pid );
				}
				$order = wc_get_order( $order_id );
				if ( ! $order instanceof WC_Order || $order->has_status( 'trash' ) || ( ! Plugin::is_pos_order( $order ) && ! current_user_can( 'edit_shop_orders' ) ) ) {
					return new WP_Error( 'shoptill_not_found', __( 'Order not found.', 'shoptill' ), array( 'status' => 404 ) );
				}
				if ( '' !== $client_id ) {
					$existing_row = self::find_idempotency( 'ex_' . $client_id );
					if ( $existing_row && ! empty( $existing_row['order_id'] ) ) {
						$rep = wc_get_order( (int) $existing_row['order_id'] );
						if ( $rep instanceof WC_Order ) {
							$ref_id = (int) $rep->get_meta( '_shoptill_exchange_refund_id' );
							$ref    = $ref_id ? wc_get_order( $ref_id ) : null;
							return array(
								'refund'      => $ref instanceof WC_Order_Refund ? array(
									'id'                 => $ref->get_id(),
									'order_id'           => $order->get_id(),
									'amount'             => (float) $ref->get_amount(),
									'reason'             => $ref->get_reason(),
									'credit_note_number' => (string) $ref->get_meta( self::META_CREDIT_NOTE ),
								) : null,
								'order'       => Rest::order_payload( $rep ),
								'net_due'     => (float) $rep->get_meta( '_shoptill_exchange_net_due' ),
								'credit_note' => $ref instanceof WC_Order_Refund ? self::credit_note_payload( $ref, $order ) : null,
							);
						}
					}
				}

				$reg_id   = isset( $payload['register_id'] ) ? Plugin::text( $payload['register_id'] ) : ( $order->get_meta( self::META_REGISTER )['id'] ?? '' );
				$register = Settings::register( $reg_id );
				if ( ! $register ) {
					return new WP_Error( 'shoptill_register', __( 'Unknown register.', 'shoptill' ), array( 'status' => 422 ) );
				}

				$decimals = wc_get_price_decimals();
				$built    = self::build_refund_lines( $order, $return_items, $decimals );
				if ( is_wp_error( $built ) ) {
					return $built;
				}
				$line_items   = $built['line_items'];
				$return_total = round( min( $built['amount'], (float) $order->get_remaining_refund_amount() ), $decimals );
				if ( $return_total < 0 ) {
					return new WP_Error( 'shoptill_refund_amount', __( 'Invalid exchange return total.', 'shoptill' ), array( 'status' => 422 ) );
				}

				$problems     = array();
				$needs_review = false;
				$cashier_id   = get_current_user_id();
				$items        = self::build_items( $new_lines, false, $problems, $needs_review, $cashier_id );
				if ( is_wp_error( $items ) ) {
					return $items;
				}

				$new_order = new WC_Order();
				$new_order->set_created_via( Plugin::SOURCE );
				$new_order->set_prices_include_tax( wc_prices_include_tax() );
				$new_order->set_currency( self::base_currency() );
				$cust_id  = isset( $payload['customer_id'] ) ? (int) $payload['customer_id'] : $order->get_customer_id();
				$customer = self::set_customer( $new_order, $cust_id );
				$exempt   = self::resolve_tax_exempt( $payload, $customer, $cashier_id, false, $problems, $needs_review );
				if ( is_wp_error( $exempt ) ) {
					return $exempt;
				}
				$is_exempt = $exempt['exempt'];
				if ( $is_exempt ) {
					$new_order->update_meta_data( 'is_vat_exempt', 'yes' );
				}
				foreach ( $items as $item ) {
					$new_order->add_item( $item );
				}
				$new_order->calculate_totals( true );
				self::apply_line_discounts( $new_order, $items, $new_lines );
				$new_order->calculate_totals( true );
				if ( ! $is_exempt ) {
					self::keep_shelf_prices( $new_order );
				}
				$new_total      = (float) $new_order->get_total();
				$net_due        = round( $new_total - $return_total, $decimals );
				$credit_applied = round( min( $return_total, $new_total ), $decimals );
				$tol            = self::tolerance( $new_order );
				$payments       = self::sanitize_payments( isset( $payload['payments'] ) ? (array) $payload['payments'] : array() );
				if ( is_wp_error( $payments ) ) {
					self::discard( $new_order );
					return $payments;
				}
				$paid = array_sum( wp_list_pluck( $payments, 'amount' ) );
				if ( $net_due > $tol && $paid + $tol < $net_due ) {
					self::discard( $new_order );
					return new WP_Error( 'shoptill_underpaid', __( 'Payments do not cover the exchange balance.', 'shoptill' ), array( 'status' => 422, 'total' => $net_due ) );
				}
				if ( $net_due >= -$tol && $paid > max( 0.0, $net_due ) + $tol ) {
					self::discard( $new_order );
					return new WP_Error( 'shoptill_overpaid', __( 'Payments exceed the exchange balance.', 'shoptill' ), array( 'status' => 422 ) );
				}

				$refund_back = $net_due < -$tol ? round( -$net_due, $decimals ) : 0.0;
				$methods     = Settings::payment_methods();
				$ref_legs    = array();
				$ref_method  = '';
				if ( $refund_back > 0 ) {
					$ref_payload = $payload;
					if ( empty( $ref_payload['method'] ) && empty( $ref_payload['payments'] ) && empty( $ref_payload['refund_payments'] ) ) {
						$ref_payload['method'] = 'cash';
					}
					$resolved = self::resolve_refund_payments( $order, $ref_payload, $refund_back, $methods, $decimals );
					if ( is_wp_error( $resolved ) ) {
						self::discard( $new_order );
						return $resolved;
					}
					$ref_legs   = $resolved['legs'];
					$ref_method = $resolved['method'];
				}

				$cn_number = self::next_sequence( 'credit_note_' . $register['id'], 'CN-' );
				if ( is_wp_error( $cn_number ) ) {
					self::discard( $new_order );
					return $cn_number;
				}
				$restock = true;
				foreach ( $return_items as $ri ) {
					if ( is_array( $ri ) && array_key_exists( 'restock', $ri ) && ! $ri['restock'] ) {
						$restock = false;
						break;
					}
				}
				$reason = isset( $payload['reason'] ) && '' !== trim( (string) $payload['reason'] )
					? sanitize_text_field( $payload['reason'] )
					: __( 'Exchange at the till', 'shoptill' );
				$ref_meta = array_filter(
					array(
						self::META_REGISTER        => $register,
						self::META_CASHIER         => $cashier_id,
						self::META_CREDIT_NOTE     => $cn_number,
						self::META_EXCHANGE_CREDIT => $credit_applied > 0 ? $credit_applied : null,
						self::META_REFUND_BY       => $refund_back > 0 ? $ref_method : null,
						self::META_REFUND_PAYMENTS => $ref_legs ? $ref_legs : null,
					)
				);
				$refund = self::create_refund_record( $order, $return_total, $reason, $line_items, $restock, $ref_meta );
				if ( is_wp_error( $refund ) ) {
					self::discard( $new_order );
					return $refund;
				}

				$new_order->update_meta_data( self::META_REGISTER, $register );
				$new_order->update_meta_data( self::META_CASHIER, $cashier_id );
				$new_order->update_meta_data( self::META_EXCHANGE_CREDIT, $credit_applied );
				$new_order->update_meta_data( self::META_EXCHANGED_FROM, $order->get_id() );
				$new_order->update_meta_data( '_shoptill_exchange_refund_id', $refund->get_id() );
				$new_order->update_meta_data( '_shoptill_exchange_net_due', $net_due );
				if ( '' !== $client_id ) {
					$new_order->update_meta_data( self::META_CLIENT_ID, 'ex_' . $client_id );
				}
				self::set_payments( $new_order, $payments );
				$new_order->set_date_paid( time() );
				$new_order->set_status(
					self::paid_status( $new_order ),
					/* translators: %s: original order number */
					sprintf( __( 'Exchange from order #%s.', 'shoptill' ), $order->get_order_number() )
				);
				$new_order->save();
				Costs::stamp_items( $new_order );
				Fiscal::seal_refund( $refund, $order, $cn_number );
				Fiscal::seal_order( $new_order, array( 'offline' => false ) );

				$order->update_meta_data( self::META_EXCHANGED_TO, $new_order->get_id() );
				/* translators: %s: replacement order number */
				$order->add_order_note( sprintf( __( 'Exchanged to order #%s.', 'shoptill' ), $new_order->get_order_number() ) );
				$order->save();

				if ( '' !== $client_id ) {
					self::record_idempotency( 'ex_' . $client_id, $new_order->get_id(), 'done' );
				}

				return array(
					'refund'      => array(
						'id'                 => $refund->get_id(),
						'order_id'           => $order->get_id(),
						'amount'             => (float) $refund->get_amount(),
						'reason'             => $refund->get_reason(),
						'credit_note_number' => $cn_number,
					),
					'order'       => Rest::order_payload( wc_get_order( $new_order->get_id() ) ),
					'net_due'     => $net_due,
					'credit_note' => self::credit_note_payload( $refund, $order ),
				);
			}
		);
	}
}
