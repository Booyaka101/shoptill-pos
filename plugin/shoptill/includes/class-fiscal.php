<?php
namespace ShopTill;

use WC_Abstract_Order;
use WC_Data_Exception;
use WC_Order;
use WC_Order_Item;
use WC_Order_Item_Fee;
use WC_Order_Item_Product;
use WC_Order_Item_Shipping;
use WC_Order_Item_Tax;
use WC_Order_Refund;
use WP_Error;
use WP_REST_Request;

defined( 'ABSPATH' ) || exit;

/**
 * Append-only SHA-256 fiscal ledger, gapless document numbering, tax breakdowns, reprints and tamper guard.
 */
final class Fiscal {

	const META_DOC_NUMBER    = '_shoptill_fiscal_doc_number';
	const META_HASH          = '_shoptill_fiscal_hash';
	const META_LEDGER_ID     = '_shoptill_fiscal_ledger_id';
	const META_SNAPSHOT      = '_shoptill_fiscal_snapshot';
	const META_REPRINT_COUNT = '_shoptill_reprint_count';

	/**
	 * Re-entrant save depth keyed by order ID so legitimate ShopTill internal updates skip tamper errors.
	 *
	 * @var array<int, int>
	 */
	private static $internal_saves = array();

	/**
	 * Order IDs currently being deleted so cleanup does not trigger sealed-order errors.
	 *
	 * @var array<int, bool>
	 */
	private static $deleting_ids = array();

	public static function init() {
		add_action( 'woocommerce_before_order_object_save', array( __CLASS__, 'guard_order_save' ), 20, 1 );
		add_action( 'woocommerce_before_order_item_object_save', array( __CLASS__, 'guard_order_item_save' ), 20, 1 );
		add_action( 'before_delete_post', array( __CLASS__, 'mark_deleting' ), 10, 1 );
		add_action( 'woocommerce_before_delete_order', array( __CLASS__, 'mark_deleting' ), 10, 1 );
	}

	/**
	 * Marks an order ID as being deleted during test/admin cleanup.
	 *
	 * @param int $order_id Order post ID.
	 */
	public static function mark_deleting( $order_id ) {
		$order_id = (int) $order_id;
		if ( $order_id > 0 ) {
			self::$deleting_ids[ $order_id ] = true;
		}
	}

	/**
	 * Executes a callback while permitting internal fiscal metadata saves on the order ID.
	 *
	 * @param int      $order_id Order ID.
	 * @param callable $fn       Callback to execute.
	 * @return mixed
	 */
	public static function run_internal_save( $order_id, callable $fn ) {
		$id                           = (int) $order_id;
		self::$internal_saves[ $id ]  = ( self::$internal_saves[ $id ] ?? 0 ) + 1;
		try {
			return $fn();
		} finally {
			self::$internal_saves[ $id ]--;
			if ( self::$internal_saves[ $id ] <= 0 ) {
				unset( self::$internal_saves[ $id ] );
			}
		}
	}

	private static function is_internal_save( $order_id ) {
		$id = (int) $order_id;
		return ! empty( self::$internal_saves[ $id ] ) || ! empty( self::$deleting_ids[ $id ] );
	}

	/**
	 * Accumulates per-rate tax breakdown rows for an order or refund.
	 *
	 * @param array<int, array<string, mixed>> $by_tax Target map keyed by rate_id.
	 * @param WC_Abstract_Order                $order  Order or refund.
	 * @param float                            $sign   1.0 for sales, -1.0 for refunds.
	 */
	public static function accumulate_tax_rows( array &$by_tax, WC_Abstract_Order $order, $sign = 1.0 ) {
		foreach ( $order->get_items( 'tax' ) as $tax_item ) {
			if ( ! $tax_item instanceof WC_Order_Item_Tax ) {
				continue;
			}
			$rate_id = (int) $tax_item->get_rate_id();
			if ( ! isset( $by_tax[ $rate_id ] ) ) {
				$by_tax[ $rate_id ] = array(
					'rate_id' => $rate_id,
					'label'   => (string) $tax_item->get_label(),
					'rate'    => (float) $tax_item->get_rate_percent(),
					'net'     => 0.0,
					'tax'     => 0.0,
					'gross'   => 0.0,
				);
			}
			$tax_amt                       = $sign * ( (float) $tax_item->get_tax_total() + (float) $tax_item->get_shipping_tax_total() );
			$by_tax[ $rate_id ]['tax']    += $tax_amt;
			$by_tax[ $rate_id ]['gross']  += $tax_amt;
		}
		foreach ( array_merge( $order->get_items(), $order->get_items( 'shipping' ), $order->get_items( 'fee' ) ) as $item ) {
			$taxes = $item->get_taxes();
			$net   = $sign * (float) $item->get_total();
			foreach ( (array) ( $taxes['total'] ?? array() ) as $rate_id => $amount ) {
				if ( '' === $amount || ! is_numeric( $amount ) ) {
					continue;
				}
				$rid = (int) $rate_id;
				if ( isset( $by_tax[ $rid ] ) ) {
					$by_tax[ $rid ]['net']   += $net;
					$by_tax[ $rid ]['gross'] += $net;
				}
			}
		}
	}

	/**
	 * Returns rounded per-rate VAT/GST breakdown rows for an order or refund.
	 *
	 * @param WC_Abstract_Order $order Order or refund.
	 * @return array<int, array<string, mixed>>
	 */
	public static function tax_breakdown( WC_Abstract_Order $order ) {
		$decimals = wc_get_price_decimals();
		$rows     = array();
		self::accumulate_tax_rows( $rows, $order, 1.0 );
		$out = array();
		foreach ( $rows as $row ) {
			$out[] = array(
				'rate_id' => (int) $row['rate_id'],
				'label'   => (string) $row['label'],
				'rate'    => (float) $row['rate'],
				'net'     => round( (float) $row['net'], $decimals ),
				'tax'     => round( (float) $row['tax'], $decimals ),
				'gross'   => round( (float) $row['gross'], $decimals ),
			);
		}
		return $out;
	}

	/**
	 * Seals a new POS order into the append-only SHA-256 fiscal ledger with a gapless invoice number.
	 *
	 * @param WC_Order $order   Saved order.
	 * @param array    $context Optional creation context.
	 * @return array<string, mixed>|null
	 */
	public static function seal_order( WC_Order $order, array $context = array() ) {
		if ( $order->get_id() <= 0 ) {
			return null;
		}
		$reg_meta    = $order->get_meta( Orders::META_REGISTER );
		$register_id = is_array( $reg_meta ) ? sanitize_key( (string) ( $reg_meta['id'] ?? '' ) ) : '';
		$outlet_id   = is_array( $reg_meta ) ? sanitize_text_field( (string) ( $reg_meta['outlet'] ?? '' ) ) : '';
		$lock_key    = 'fiscal_' . ( '' !== $register_id ? $register_id : 'default' );

		return Locks::with_keys(
			array( $lock_key ),
			static function () use ( $order, $context, $register_id, $outlet_id ) {
				$existing = self::find_ledger_row( 'order', $order->get_id(), 'sale' );
				if ( $existing ) {
					if ( '' === (string) $order->get_meta( self::META_HASH ) ) {
						self::run_internal_save(
							$order->get_id(),
							static function () use ( $order, $existing ) {
								$order->update_meta_data( self::META_DOC_NUMBER, $existing['doc_number'] );
								$order->update_meta_data( self::META_HASH, $existing['entry_hash'] );
								$order->update_meta_data( self::META_LEDGER_ID, (int) $existing['id'] );
								$order->save();
							}
						);
					}
					return self::order_fiscal( $order );
				}

				$ts          = $order->get_date_created() ? $order->get_date_created()->getTimestamp() : time();
				$year        = gmdate( 'Y', $ts );
				$seq_key     = 'inv_' . ( '' !== $register_id ? $register_id : 'default' ) . '_' . $year;
				$seq_no      = Schema::allocate_sequence_val( $seq_key );
				$doc_number  = sprintf( 'INV-%s-%06d', $year, $seq_no );
				$doc_number  = (string) apply_filters( 'shoptill_format_invoice_number', $doc_number, $seq_no, $register_id, $year, $order );
				$prev_row    = self::find_ledger_row( 'register_last', $register_id );
				$prev_hash   = $prev_row ? (string) $prev_row['entry_hash'] : str_repeat( '0', 64 );
				$breakdown   = self::tax_breakdown( $order );
				$snapshot    = self::build_snapshot( $order );
				$created_utc = gmdate( 'Y-m-d H:i:s', $ts );
				$is_offline  = ! empty( $context['offline'] ) || 'yes' === $order->get_meta( Orders::META_OFFLINE );

				$canonical = array(
					'doc_type'       => 'sale',
					'doc_number'     => $doc_number,
					'seq_no'         => $seq_no,
					'register_id'    => $register_id,
					'outlet_id'      => $outlet_id,
					'order_id'       => $order->get_id(),
					'refund_id'      => null,
					'currency'       => (string) $order->get_currency(),
					'gross_total'    => wc_format_decimal( (float) $order->get_total(), 6 ),
					'tax_total'      => wc_format_decimal( (float) $order->get_total_tax(), 6 ),
					'tax_breakdown'  => $breakdown,
					'cashier_id'     => (int) $order->get_meta( Orders::META_CASHIER ),
					'created_at_utc' => $created_utc,
					'snapshot'       => $snapshot,
				);
				$payload_json = wp_json_encode( $canonical );
				$entry_hash   = hash( 'sha256', $prev_hash . '|' . $payload_json );

				$seal = apply_filters(
					'shoptill_fiscal_seal',
					array(
						'fiscal_status' => 'sealed',
						'adapter_id'    => '',
						'adapter_meta'  => array(),
					),
					$order,
					$canonical
				);
				$seal = is_array( $seal ) ? $seal : array();

				$ledger_id = self::insert_ledger_row(
					array(
						'outlet_id'          => $outlet_id,
						'register_id'        => $register_id,
						'doc_type'           => 'sale',
						'seq_no'             => $seq_no,
						'doc_number'         => $doc_number,
						'order_id'           => $order->get_id(),
						'refund_id'          => null,
						'parent_ledger_id'   => null,
						'currency'           => (string) $order->get_currency(),
						'gross_total'        => $canonical['gross_total'],
						'tax_total'          => $canonical['tax_total'],
						'tax_breakdown_json' => wp_json_encode( $breakdown ),
						'payload_json'       => $payload_json,
						'prev_hash'          => $prev_hash,
						'entry_hash'         => $entry_hash,
						'fiscal_status'      => sanitize_key( (string) ( $seal['fiscal_status'] ?? 'sealed' ) ),
						'adapter_id'         => sanitize_key( (string) ( $seal['adapter_id'] ?? '' ) ),
						'adapter_meta_json'  => wp_json_encode( is_array( $seal['adapter_meta'] ?? null ) ? $seal['adapter_meta'] : array() ),
						'cashier_id'         => $canonical['cashier_id'],
						'created_at_utc'     => $created_utc,
						'offline_at_utc'     => $is_offline ? $created_utc : null,
					)
				);

				self::run_internal_save(
					$order->get_id(),
					static function () use ( $order, $doc_number, $entry_hash, $ledger_id, $snapshot ) {
						$order->update_meta_data( self::META_DOC_NUMBER, $doc_number );
						$order->update_meta_data( self::META_HASH, $entry_hash );
						$order->update_meta_data( self::META_LEDGER_ID, $ledger_id );
						$order->update_meta_data( self::META_SNAPSHOT, $snapshot );
						$order->save();
					}
				);

				return self::order_fiscal( $order );
			}
		);
	}

	/**
	 * Appends a credit-note entry to the fiscal ledger linked to the parent sale if present.
	 *
	 * @param WC_Order_Refund $refund    Saved refund object.
	 * @param WC_Order        $order     Parent order.
	 * @param string          $cn_number Credit note number.
	 * @return array<string, mixed>|null
	 */
	public static function seal_refund( WC_Order_Refund $refund, WC_Order $order, $cn_number = '' ) {
		if ( $refund->get_id() <= 0 ) {
			return null;
		}
		$reg_meta = $refund->get_meta( Orders::META_REGISTER );
		if ( ! is_array( $reg_meta ) ) {
			$reg_meta = $order->get_meta( Orders::META_REGISTER );
		}
		$register_id = is_array( $reg_meta ) ? sanitize_key( (string) ( $reg_meta['id'] ?? '' ) ) : '';
		$outlet_id   = is_array( $reg_meta ) ? sanitize_text_field( (string) ( $reg_meta['outlet'] ?? '' ) ) : '';
		$lock_key    = 'fiscal_' . ( '' !== $register_id ? $register_id : 'default' );

		return Locks::with_keys(
			array( $lock_key ),
			static function () use ( $refund, $order, $cn_number, $register_id, $outlet_id ) {
				$existing = self::find_ledger_row( 'refund', $refund->get_id() );
				if ( $existing ) {
					return $existing;
				}
				$doc_number = '' !== $cn_number ? (string) $cn_number : (string) $refund->get_meta( Orders::META_CREDIT_NOTE );
				$reg_key    = '' !== $register_id ? $register_id : 'default';
				if ( '' === $doc_number ) {
					$seq_key    = 'credit_note_' . $reg_key;
					$seq_no     = Schema::allocate_sequence_val( $seq_key );
					$formatted  = 'CN-' . str_pad( (string) $seq_no, 6, '0', STR_PAD_LEFT );
					$doc_number = (string) apply_filters( 'shoptill_format_credit_note_number', $formatted, $seq_no, $seq_key );
				} else {
					$seq_no = preg_match( '/(\d+)$/', $doc_number, $m )
						? (int) $m[1]
						: Schema::allocate_sequence_val( 'cn_fiscal_' . $reg_key );
				}

				$parent_ledger_id = (int) $order->get_meta( self::META_LEDGER_ID );
				if ( $parent_ledger_id <= 0 ) {
					$parent_row       = self::find_ledger_row( 'order', $order->get_id(), 'sale' );
					$parent_ledger_id = $parent_row ? (int) $parent_row['id'] : 0;
				}

				$ts          = $refund->get_date_created() ? $refund->get_date_created()->getTimestamp() : time();
				$created_utc = gmdate( 'Y-m-d H:i:s', $ts );
				$prev_row    = self::find_ledger_row( 'register_last', $register_id );
				$prev_hash   = $prev_row ? (string) $prev_row['entry_hash'] : str_repeat( '0', 64 );
				$breakdown   = self::tax_breakdown( $refund );
				$canonical   = array(
					'doc_type'         => 'credit_note',
					'doc_number'       => $doc_number,
					'seq_no'           => $seq_no,
					'register_id'      => $register_id,
					'outlet_id'        => $outlet_id,
					'order_id'         => $order->get_id(),
					'refund_id'        => $refund->get_id(),
					'parent_ledger_id' => $parent_ledger_id > 0 ? $parent_ledger_id : null,
					'currency'         => (string) $order->get_currency(),
					'gross_total'      => wc_format_decimal( (float) $refund->get_total(), 6 ),
					'tax_total'        => wc_format_decimal( (float) $refund->get_total_tax(), 6 ),
					'tax_breakdown'    => $breakdown,
					'cashier_id'       => (int) $refund->get_meta( Orders::META_CASHIER ),
					'created_at_utc'   => $created_utc,
				);
				$payload_json = wp_json_encode( $canonical );
				$entry_hash   = hash( 'sha256', $prev_hash . '|' . $payload_json );

				$seal = apply_filters(
					'shoptill_fiscal_seal',
					array(
						'fiscal_status' => 'sealed',
						'adapter_id'    => '',
						'adapter_meta'  => array(),
					),
					$refund,
					$canonical
				);
				$seal = is_array( $seal ) ? $seal : array();

				$ledger_id = self::insert_ledger_row(
					array(
						'outlet_id'          => $outlet_id,
						'register_id'        => $register_id,
						'doc_type'           => 'credit_note',
						'seq_no'             => $seq_no,
						'doc_number'         => $doc_number,
						'order_id'           => $order->get_id(),
						'refund_id'          => $refund->get_id(),
						'parent_ledger_id'   => $parent_ledger_id > 0 ? $parent_ledger_id : null,
						'currency'           => (string) $order->get_currency(),
						'gross_total'        => $canonical['gross_total'],
						'tax_total'          => $canonical['tax_total'],
						'tax_breakdown_json' => wp_json_encode( $breakdown ),
						'payload_json'       => $payload_json,
						'prev_hash'          => $prev_hash,
						'entry_hash'         => $entry_hash,
						'fiscal_status'      => sanitize_key( (string) ( $seal['fiscal_status'] ?? 'sealed' ) ),
						'adapter_id'         => sanitize_key( (string) ( $seal['adapter_id'] ?? '' ) ),
						'adapter_meta_json'  => wp_json_encode( is_array( $seal['adapter_meta'] ?? null ) ? $seal['adapter_meta'] : array() ),
						'cashier_id'         => $canonical['cashier_id'],
						'created_at_utc'     => $created_utc,
						'offline_at_utc'     => null,
					)
				);

				if ( '' === (string) $refund->get_meta( Orders::META_CREDIT_NOTE ) ) {
					$refund->update_meta_data( Orders::META_CREDIT_NOTE, $doc_number );
				}
				$refund->update_meta_data( self::META_DOC_NUMBER, $doc_number );
				$refund->update_meta_data( self::META_HASH, $entry_hash );
				$refund->update_meta_data( self::META_LEDGER_ID, $ledger_id );
				$refund->save();

				return array(
					'id'         => $ledger_id,
					'doc_number' => $doc_number,
					'entry_hash' => $entry_hash,
				);
			}
		);
	}

	/**
	 * Builds the `fiscal` sub-object embedded in order REST payloads and receipts.
	 *
	 * @param WC_Order $order Order object.
	 * @return array<string, mixed>
	 */
	public static function order_fiscal( WC_Order $order ) {
		return array(
			'doc_number'    => (string) $order->get_meta( self::META_DOC_NUMBER ),
			'entry_hash'    => (string) $order->get_meta( self::META_HASH ),
			'copy_number'   => (int) $order->get_meta( self::META_REPRINT_COUNT ),
			'tax_breakdown' => self::tax_breakdown( $order ),
		);
	}

	/**
	 * Atomically increments an order's reprint counter and returns updated copy metadata.
	 *
	 * @param WC_Order $order Order object.
	 * @return array<string, mixed>|WP_Error
	 */
	public static function reprint( WC_Order $order ) {
		$order_id = $order->get_id();
		return Locks::with_keys(
			array( 'shoptill_order_' . $order_id ),
			static function () use ( $order_id ) {
				$fresh = wc_get_order( $order_id );
				if ( ! $fresh instanceof WC_Order ) {
					return new WP_Error( 'shoptill_not_found', __( 'Order not found.', 'shoptill' ), array( 'status' => 404 ) );
				}
				$count = (int) $fresh->get_meta( self::META_REPRINT_COUNT ) + 1;
				self::run_internal_save(
					$order_id,
					static function () use ( $fresh, $count ) {
						$fresh->update_meta_data( self::META_REPRINT_COUNT, $count );
						$fresh->save();
					}
				);
				return array(
					'order_id'     => $order_id,
					'copy_number'  => $count,
					'doc_number'   => (string) $fresh->get_meta( self::META_DOC_NUMBER ),
					'entry_hash'   => (string) $fresh->get_meta( self::META_HASH ),
					'reprinted_at' => time(),
				);
			}
		);
	}

	/**
	 * Lists fiscal ledger rows filtered optionally by register ID.
	 *
	 * @param WP_REST_Request $request REST request.
	 * @return array<string, mixed>
	 */
	public static function ledger( WP_REST_Request $request ) {
		global $wpdb;
		$table       = Schema::table( 'fiscal_ledger' );
		$register_id = sanitize_key( Plugin::text( $request['register_id'] ?? '' ) );
		$limit       = min( 500, max( 1, (int) ( $request['limit'] ?? 50 ) ) );

		if ( '' !== $register_id ) {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Queries append-only fiscal ledger by register.
			$rows = $wpdb->get_results(
				$wpdb->prepare(
					'SELECT * FROM %i WHERE register_id = %s ORDER BY id DESC LIMIT %d',
					$table,
					$register_id,
					$limit
				),
				ARRAY_A
			);
		} else {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Queries append-only fiscal ledger across registers.
			$rows = $wpdb->get_results(
				$wpdb->prepare(
					'SELECT * FROM %i ORDER BY id DESC LIMIT %d',
					$table,
					$limit
				),
				ARRAY_A
			);
		}

		$entries = array();
		foreach ( (array) $rows as $row ) {
			$entries[] = array(
				'id'               => (int) $row['id'],
				'outlet_id'        => (string) $row['outlet_id'],
				'register_id'      => (string) $row['register_id'],
				'doc_type'         => (string) $row['doc_type'],
				'seq_no'           => (int) $row['seq_no'],
				'doc_number'       => (string) $row['doc_number'],
				'order_id'         => (int) $row['order_id'],
				'refund_id'        => null === $row['refund_id'] ? null : (int) $row['refund_id'],
				'parent_ledger_id' => null === $row['parent_ledger_id'] ? null : (int) $row['parent_ledger_id'],
				'currency'         => (string) $row['currency'],
				'gross_total'      => (float) $row['gross_total'],
				'tax_total'        => (float) $row['tax_total'],
				'tax_breakdown'    => json_decode( (string) $row['tax_breakdown_json'], true ) ?: array(),
				'prev_hash'        => (string) $row['prev_hash'],
				'entry_hash'       => (string) $row['entry_hash'],
				'fiscal_status'    => (string) $row['fiscal_status'],
				'adapter_id'       => (string) $row['adapter_id'],
				'cashier_id'       => (int) $row['cashier_id'],
				'created_at_utc'   => (string) $row['created_at_utc'],
				'offline_at_utc'   => $row['offline_at_utc'],
			);
		}
		return array( 'entries' => $entries );
	}

	/**
	 * Walks the SHA-256 fiscal ledger chain and verifies every prev_hash, entry_hash and column digest.
	 *
	 * @param WP_REST_Request $request REST request.
	 * @return array{valid: bool, checked: int, broken_id: int|null}
	 */
	public static function verify( WP_REST_Request $request ) {
		global $wpdb;
		$table       = Schema::table( 'fiscal_ledger' );
		$register_id = sanitize_key( Plugin::text( $request['register_id'] ?? '' ) );

		if ( '' !== $register_id ) {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Walks fiscal ledger rows in insertion order for verification.
			$rows = $wpdb->get_results(
				$wpdb->prepare( 'SELECT * FROM %i WHERE register_id = %s ORDER BY id ASC', $table, $register_id ),
				ARRAY_A
			);
		} else {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Walks all fiscal ledger rows in insertion order for verification.
			$rows = $wpdb->get_results( $wpdb->prepare( 'SELECT * FROM %i ORDER BY id ASC', $table ), ARRAY_A );
		}

		$checked    = 0;
		$last_hash  = array();
		$last_seq   = array();
		$zero_chain = str_repeat( '0', 64 );

		foreach ( (array) $rows as $row ) {
			$checked++;
			$reg           = (string) $row['register_id'];
			$reg_key       = '' !== $reg ? $reg : 'default';
			$doc_type      = (string) $row['doc_type'];
			$seq_key       = 'sale' === $doc_type
				? 'sale:' . $reg_key . ':' . substr( (string) $row['created_at_utc'], 0, 4 )
				: $doc_type . ':' . $reg_key;
			$expected_seq  = isset( $last_seq[ $seq_key ] ) ? $last_seq[ $seq_key ] + 1 : 1;
			$seq_no        = (int) $row['seq_no'];
			$expected_prev = isset( $last_hash[ $reg ] ) ? $last_hash[ $reg ] : $zero_chain;
			$recomputed    = hash( 'sha256', (string) $row['prev_hash'] . '|' . (string) $row['payload_json'] );
			$decoded       = json_decode( (string) $row['payload_json'], true );

			$columns_match = is_array( $decoded )
				&& ( (string) ( $decoded['doc_type'] ?? '' ) === $doc_type )
				&& ( (string) ( $decoded['doc_number'] ?? '' ) === (string) $row['doc_number'] )
				&& ( (int) ( $decoded['seq_no'] ?? 0 ) === $seq_no )
				&& ( (int) ( $decoded['order_id'] ?? 0 ) === (int) $row['order_id'] )
				&& ( (string) ( $decoded['register_id'] ?? '' ) === $reg )
				&& ( (string) ( $decoded['currency'] ?? '' ) === (string) $row['currency'] )
				&& ( (string) ( $decoded['gross_total'] ?? '' ) === (string) $row['gross_total'] )
				&& ( (string) ( $decoded['tax_total'] ?? '' ) === (string) $row['tax_total'] );

			if ( $row['prev_hash'] !== $expected_prev || $row['entry_hash'] !== $recomputed || ! $columns_match || $seq_no !== $expected_seq ) {
				return array(
					'valid'     => false,
					'checked'   => $checked,
					'broken_id' => (int) $row['id'],
				);
			}
			$last_hash[ $reg ]    = (string) $row['entry_hash'];
			$last_seq[ $seq_key ] = $seq_no;
		}

		return array(
			'valid'     => true,
			'checked'   => $checked,
			'broken_id' => null,
		);
	}

	/**
	 * Blocks unauthorized mutations to sealed financial totals on WC_Order objects.
	 *
	 * @param mixed $order Candidate order object.
	 * @throws WC_Data_Exception When sealed order financial fields were modified.
	 */
	public static function guard_order_save( $order ) {
		if ( ! $order instanceof WC_Order || $order->get_id() <= 0 || self::is_internal_save( $order->get_id() ) ) {
			return;
		}
		if ( '' === (string) $order->get_meta( self::META_HASH ) && ! Plugin::is_pos_order( $order ) ) {
			return;
		}
		$row = self::find_ledger_row( 'order', $order->get_id(), 'sale' );
		if ( ! $row ) {
			return;
		}
		if ( apply_filters( 'shoptill_allow_sealed_edit', false, $order ) ) {
			return;
		}
		$decoded = json_decode( (string) $row['payload_json'], true );
		$sealed  = is_array( $decoded ) && is_array( $decoded['snapshot'] ?? null ) ? $decoded['snapshot'] : null;
		if ( ! $sealed ) {
			if ( abs( (float) $row['gross_total'] - (float) $order->get_total() ) > 0.0001
				|| abs( (float) $row['tax_total'] - (float) $order->get_total_tax() ) > 0.0001
				|| (string) $row['currency'] !== (string) $order->get_currency()
			) {
				throw new WC_Data_Exception( 'shoptill_fiscal_sealed', esc_html__( 'Fiscalized POS order totals cannot be modified after sealing.', 'shoptill' ) );
			}
			return;
		}
		$current = self::build_snapshot( $order );
		if ( ! self::snapshots_equal( $sealed, $current ) ) {
			throw new WC_Data_Exception( 'shoptill_fiscal_sealed', esc_html__( 'Fiscalized POS order financial fields cannot be modified after sealing.', 'shoptill' ) );
		}
	}

	/**
	 * Blocks unauthorized mutations to sealed order line quantities and amounts.
	 *
	 * @param mixed $item Candidate order item.
	 * @throws WC_Data_Exception When a sealed line item's quantity or total was modified.
	 */
	public static function guard_order_item_save( $item ) {
		if ( ! $item instanceof WC_Order_Item || $item->get_id() <= 0 ) {
			return;
		}
		if ( ! $item instanceof WC_Order_Item_Product && ! $item instanceof WC_Order_Item_Shipping && ! $item instanceof WC_Order_Item_Fee ) {
			return;
		}
		$order_id = (int) $item->get_order_id();
		if ( $order_id <= 0 || self::is_internal_save( $order_id ) ) {
			return;
		}
		$row = self::find_ledger_row( 'order', $order_id, 'sale' );
		if ( ! $row ) {
			return;
		}
		$order = wc_get_order( $order_id );
		if ( $order && apply_filters( 'shoptill_allow_sealed_edit', false, $order ) ) {
			return;
		}
		$decoded = json_decode( (string) $row['payload_json'], true );
		$items   = is_array( $decoded['snapshot']['items'] ?? null ) ? $decoded['snapshot']['items'] : null;
		if ( null === $items ) {
			return;
		}
		$key = (string) $item->get_id();
		if ( ! isset( $items[ $key ] ) ) {
			throw new WC_Data_Exception( 'shoptill_fiscal_sealed', esc_html__( 'Fiscalized POS order items cannot be altered after sealing.', 'shoptill' ) );
		}
		$expected = $items[ $key ];
		$qty      = $item instanceof WC_Order_Item_Product ? (float) $item->get_quantity() : 1.0;
		$total    = round( (float) $item->get_total(), 4 );
		if ( abs( (float) ( $expected['qty'] ?? 0 ) - $qty ) > 0.0001 || abs( (float) ( $expected['total'] ?? 0 ) - $total ) > 0.0001 ) {
			throw new WC_Data_Exception( 'shoptill_fiscal_sealed', esc_html__( 'Fiscalized POS order line amounts cannot be modified after sealing.', 'shoptill' ) );
		}
	}

	private static function build_snapshot( WC_Order $order ) {
		$items = array();
		foreach ( array_merge( $order->get_items(), $order->get_items( 'shipping' ), $order->get_items( 'fee' ) ) as $item ) {
			if ( ! $item instanceof WC_Order_Item ) {
				continue;
			}
			$items[ (string) $item->get_id() ] = array(
				'type'  => $item->get_type(),
				'qty'   => $item instanceof WC_Order_Item_Product ? (float) $item->get_quantity() : 1.0,
				'total' => round( (float) $item->get_total(), 4 ),
			);
		}
		return array(
			'currency'       => (string) $order->get_currency(),
			'total'          => round( (float) $order->get_total(), 4 ),
			'subtotal'       => round( (float) $order->get_subtotal(), 4 ),
			'discount_total' => round( (float) $order->get_discount_total(), 4 ),
			'shipping_total' => round( (float) $order->get_shipping_total(), 4 ),
			'total_tax'      => round( (float) $order->get_total_tax(), 4 ),
			'items'          => $items,
		);
	}

	private static function snapshots_equal( array $sealed, array $current ) {
		if ( (string) ( $sealed['currency'] ?? '' ) !== (string) ( $current['currency'] ?? '' ) ) {
			return false;
		}
		foreach ( array( 'total', 'subtotal', 'discount_total', 'shipping_total', 'total_tax' ) as $field ) {
			if ( abs( (float) ( $sealed[ $field ] ?? 0 ) - (float) ( $current[ $field ] ?? 0 ) ) > 0.0001 ) {
				return false;
			}
		}
		$sealed_items  = is_array( $sealed['items'] ?? null ) ? $sealed['items'] : array();
		$current_items = is_array( $current['items'] ?? null ) ? $current['items'] : array();
		if ( count( $sealed_items ) !== count( $current_items ) ) {
			return false;
		}
		foreach ( $sealed_items as $id => $expected ) {
			if ( ! isset( $current_items[ $id ] ) ) {
				return false;
			}
			$actual = $current_items[ $id ];
			if ( ( $expected['type'] ?? '' ) !== ( $actual['type'] ?? '' )
				|| abs( (float) ( $expected['qty'] ?? 0 ) - (float) ( $actual['qty'] ?? 0 ) ) > 0.0001
				|| abs( (float) ( $expected['total'] ?? 0 ) - (float) ( $actual['total'] ?? 0 ) ) > 0.0001
			) {
				return false;
			}
		}
		return true;
	}

	private static function find_ledger_row( $mode, $value, $doc_type = 'sale' ) {
		global $wpdb;
		$table = Schema::table( 'fiscal_ledger' );
		if ( 'register_last' === $mode ) {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Reads latest entry_hash in per-register chain under fiscal lock.
			$row = $wpdb->get_row(
				$wpdb->prepare( 'SELECT id, entry_hash FROM %i WHERE register_id = %s ORDER BY id DESC LIMIT 1', $table, (string) $value ),
				ARRAY_A
			);
			return is_array( $row ) ? $row : null;
		}
		if ( 'refund' === $mode ) {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Checks existing fiscal ledger row by refund_id.
			$row = $wpdb->get_row(
				$wpdb->prepare( 'SELECT id, doc_number, entry_hash FROM %i WHERE refund_id = %d LIMIT 1', $table, (int) $value ),
				ARRAY_A
			);
			return is_array( $row ) ? $row : null;
		}
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Checks existing fiscal ledger row by order_id.
		$row = $wpdb->get_row(
			$wpdb->prepare(
				'SELECT id, doc_type, doc_number, seq_no, order_id, register_id, currency, gross_total, tax_total, entry_hash, payload_json FROM %i WHERE order_id = %d AND doc_type = %s ORDER BY id ASC LIMIT 1',
				$table,
				(int) $value,
				(string) $doc_type
			),
			ARRAY_A
		);
		return is_array( $row ) ? $row : null;
	}

	private static function insert_ledger_row( array $row ) {
		global $wpdb;
		$table = Schema::table( 'fiscal_ledger' );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Inserts append-only fiscal ledger row under lock.
		$wpdb->insert(
			$table,
			$row,
			array(
				'%s',
				'%s',
				'%s',
				'%d',
				'%s',
				'%d',
				'%d',
				'%d',
				'%s',
				'%s',
				'%s',
				'%s',
				'%s',
				'%s',
				'%s',
				'%s',
				'%s',
				'%s',
				'%d',
				'%s',
				'%s',
			)
		);
		return (int) $wpdb->insert_id;
	}
}
