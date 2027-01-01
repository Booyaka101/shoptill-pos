<?php
namespace ShopTill;

use WP_Error;
use WP_REST_Request;
use WP_REST_Response;

defined( 'ABSPATH' ) || exit;

/**
 * Shift open/close lifecycle and cash drawer reconciliation backed by wp_shoptill_shifts.
 */
final class Shifts {

	const MOVES_PREFIX = 'shoptill_shift_moves_';

	/**
	 * Active open shift for the given register (or latest open shift across registers).
	 *
	 * @param string $register_id Optional register ID.
	 * @return array|null
	 */
	public static function current_for_request( $register_id = '' ) {
		$rows = self::query_shifts( sanitize_key( (string) $register_id ), 'open', 1 );
		return $rows ? self::format_shift( $rows[0] ) : null;
	}

	public static function current( WP_REST_Request $request ) {
		$register_id = Plugin::text( $request['register_id'] );
		return array( 'shift' => self::current_for_request( $register_id ) );
	}

	public static function open( WP_REST_Request $request ) {
		$register_id = Plugin::text( $request['register_id'] );
		if ( ! Settings::register( $register_id ) ) {
			return new WP_Error( 'shoptill_register', __( 'Unknown register.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$raw_float = null === $request['opening_float'] ? 0 : $request['opening_float'];
		if ( ! is_numeric( $raw_float ) || ! is_finite( (float) $raw_float ) || (float) $raw_float < 0 ) {
			return new WP_Error( 'shoptill_amount', __( 'Opening float must be a number, zero or more.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$decimals = wc_get_price_decimals();
		$float    = round( (float) $raw_float, $decimals );

		return Locks::with_keys(
			array( 'shift_reg_' . sanitize_key( $register_id ) ),
			static function () use ( $register_id, $float ) {
				global $wpdb;
				$table = Schema::table( 'shifts' );
				// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Checks for existing open shift under register lock.
				$existing = $wpdb->get_row(
					$wpdb->prepare(
						"SELECT id FROM %i WHERE register_id = %s AND status = 'open' LIMIT 1",
						$table,
						$register_id
					),
					ARRAY_A
				);
				if ( $existing ) {
					return new WP_Error( 'shoptill_shift_open', __( 'This register already has an open shift.', 'shoptill' ), array( 'status' => 409 ) );
				}
				// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Inserts new shift row.
				$ok = $wpdb->query(
					$wpdb->prepare(
						"INSERT INTO %i (register_id, opened_by, opened_at, opening_float, status) VALUES (%s, %d, %d, %s, 'open')",
						$table,
						$register_id,
						get_current_user_id(),
						time(),
						wc_format_decimal( $float, 6 )
					)
				);
				if ( false === $ok ) {
					return new WP_Error( 'shoptill_not_saved', __( 'Could not open shift.', 'shoptill' ), array( 'status' => 500 ) );
				}
				$row = self::load_row( (int) $wpdb->insert_id );
				return new WP_REST_Response( array( 'shift' => self::format_shift( $row ) ), 201 );
			}
		);
	}

	public static function cash_move( WP_REST_Request $request ) {
		$shift_id = (int) $request['id'];
		$type     = sanitize_key( Plugin::text( $request['type'] ) );
		if ( ! in_array( $type, array( 'in', 'out' ), true ) ) {
			return new WP_Error( 'shoptill_cash_move_type', __( 'Cash movement type must be in or out.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$decimals = wc_get_price_decimals();
		$raw_amt  = $request['amount'];
		$amount   = is_numeric( $raw_amt ) ? round( (float) $raw_amt, $decimals ) : 0.0;
		if ( ! is_finite( $amount ) || $amount <= 0.0 ) {
			return new WP_Error( 'shoptill_amount', __( 'Enter the cash as an amount above zero.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$note      = mb_substr( sanitize_text_field( Plugin::text( $request['note'] ?? '' ) ), 0, 200 );
		$client_id = isset( $request['client_id'] ) ? sanitize_key( Plugin::text( $request['client_id'] ) ) : '';

		return Locks::with_keys(
			array( 'shift_' . $shift_id ),
			static function () use ( $shift_id, $type, $amount, $note, $client_id ) {
				$row = self::load_row( $shift_id );
				if ( ! $row ) {
					return new WP_Error( 'shoptill_not_found', __( 'Shift not found.', 'shoptill' ), array( 'status' => 404 ) );
				}
				$option = self::MOVES_PREFIX . $shift_id;
				wp_cache_delete( $option, 'options' );
				$moves = (array) get_option( $option, array() );
				if ( '' !== $client_id ) {
					foreach ( $moves as $done ) {
						if ( is_array( $done ) && ( $done['client_id'] ?? '' ) === $client_id ) {
							return array(
								'shift'    => self::format_shift( $row ),
								'movement' => $done,
							);
						}
					}
				}
				if ( 'open' !== $row['status'] ) {
					return new WP_Error( 'shoptill_shift_closed', __( 'This shift is already closed.', 'shoptill' ), array( 'status' => 409 ) );
				}
				$user          = wp_get_current_user();
				$signed_amount = 'out' === $type ? -$amount : $amount;
				$at            = microtime( true );
				$movement      = array(
					'id'            => wp_generate_uuid4(),
					'shift_id'      => $shift_id,
					'register_id'   => $row['register_id'],
					'type'          => $type,
					'amount'        => $amount,
					'signed_amount' => $signed_amount,
					'note'          => $note,
					'cashier'       => $user->ID,
					'cashier_name'  => $user->display_name,
					'at'            => $at,
					'client_id'     => $client_id,
				);
				$moves[] = $movement;
				if ( ! update_option( $option, $moves, false ) ) {
					return new WP_Error( 'shoptill_not_saved', __( 'Could not save cash movement.', 'shoptill' ), array( 'status' => 500 ) );
				}

				// Mirror to daily cash option so calendar-day Reports::summary() includes shift moves.
				$day_opt = 'shoptill_cash_' . wp_date( 'Y-m-d' );
				wp_cache_delete( $day_opt, 'options' );
				$day_moves   = (array) get_option( $day_opt, array() );
				$day_moves[] = array(
					'register_id'  => $row['register_id'],
					'amount'       => $signed_amount,
					'reason'       => '' !== $note ? $note : ( 'out' === $type ? __( 'Cash out', 'shoptill' ) : __( 'Cash in', 'shoptill' ) ),
					'cashier'      => $user->ID,
					'cashier_name' => $user->display_name,
					'at'           => $at,
					'shift_id'     => $shift_id,
					'request_id'   => $client_id,
				);
				update_option( $day_opt, $day_moves, false );

				return array(
					'shift'    => self::format_shift( $row ),
					'movement' => $movement,
				);
			}
		);
	}

	public static function close( WP_REST_Request $request ) {
		$shift_id    = (int) $request['id'];
		$raw_counted = null !== $request['counted_cash'] ? $request['counted_cash'] : $request['counted'];
		if ( ! is_numeric( $raw_counted ) || ! is_finite( (float) $raw_counted ) || (float) $raw_counted < 0 ) {
			return new WP_Error( 'shoptill_amount', __( 'Enter the cash counted as an amount.', 'shoptill' ), array( 'status' => 422 ) );
		}
		$decimals      = wc_get_price_decimals();
		$counted_cash  = round( (float) $raw_counted, $decimals );
		$variance_note = sanitize_textarea_field( Plugin::text( $request['variance_note'] ?? '' ) );
		$denom_json    = is_array( $request['denominations'] ) ? wp_json_encode( $request['denominations'] ) : null;
		$blind         = rest_sanitize_boolean( $request['blind'] ?? false );

		return Locks::with_keys(
			array( 'shift_' . $shift_id ),
			static function () use ( $shift_id, $counted_cash, $variance_note, $denom_json, $decimals, $blind ) {
				global $wpdb;
				$row = self::load_row( $shift_id );
				if ( ! $row ) {
					return new WP_Error( 'shoptill_not_found', __( 'Shift not found.', 'shoptill' ), array( 'status' => 404 ) );
				}
				if ( 'open' !== $row['status'] ) {
					return new WP_Error( 'shoptill_shift_closed', __( 'This shift is already closed.', 'shoptill' ), array( 'status' => 409 ) );
				}
				$closed_at     = time();
				$expected_cash = self::compute_expected_cash( $row, $closed_at );
				$variance      = round( $counted_cash - $expected_cash, $decimals );
				$table         = Schema::table( 'shifts' );
				$user          = wp_get_current_user();

				// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Closes shift atomically under shift lock.
				$updated = $wpdb->query(
					$wpdb->prepare(
						"UPDATE %i SET status = 'closed', closed_by = %d, closed_at = %d, expected_cash = %s, counted_cash = %s, variance = %s, variance_note = %s, denominations_json = %s WHERE id = %d",
						$table,
						$user->ID,
						$closed_at,
						wc_format_decimal( $expected_cash, 6 ),
						wc_format_decimal( $counted_cash, 6 ),
						wc_format_decimal( $variance, 6 ),
						$variance_note,
						null === $denom_json ? '' : $denom_json,
						$shift_id
					)
				);
				if ( false === $updated ) {
					return new WP_Error( 'shoptill_not_saved', __( 'Could not close shift.', 'shoptill' ), array( 'status' => 500 ) );
				}

				$close_opt = 'shoptill_closes_' . wp_date( 'Y-m-d' );
				wp_cache_delete( $close_opt, 'options' );
				$closes   = (array) get_option( $close_opt, array() );
				$closes[] = array(
					'register_id'  => $row['register_id'],
					'float'        => round( (float) $row['opening_float'], $decimals ),
					'counted'      => $counted_cash,
					'expected'     => $expected_cash,
					'difference'   => $variance,
					'cashier'      => $user->ID,
					'cashier_name' => $user->display_name,
					'at'           => microtime( true ),
					'shift_id'     => $shift_id,
				);
				update_option( $close_opt, $closes, false );

				$shift_payload = self::format_shift( self::load_row( $shift_id ) );
				if ( $blind && ! current_user_can( 'manage_woocommerce' ) ) {
					$shift_payload['expected_cash'] = null;
					$shift_payload['variance']      = null;
					$shift_payload['blind']         = true;
				}
				return array( 'shift' => $shift_payload );
			}
		);
	}

	public static function list_shifts( WP_REST_Request $request ) {
		$register_id = Plugin::text( $request['register_id'] );
		$limit       = min( 100, max( 1, (int) ( $request['limit'] ? $request['limit'] : 20 ) ) );
		$rows        = self::query_shifts( $register_id, '', $limit );
		return array( 'shifts' => array_map( array( __CLASS__, 'format_shift' ), $rows ) );
	}

	private static function query_shifts( $register_id, $status, $limit ) {
		global $wpdb;
		$table = Schema::table( 'shifts' );
		$where = array();
		$args  = array( $table );
		if ( '' !== $register_id ) {
			$where[] = 'register_id = %s';
			$args[]  = $register_id;
		}
		if ( '' !== $status ) {
			$where[] = 'status = %s';
			$args[]  = $status;
		}
		$sql    = 'SELECT * FROM %i' . ( $where ? ' WHERE ' . implode( ' AND ', $where ) : '' ) . ' ORDER BY opened_at DESC, id DESC LIMIT %d';
		$args[] = (int) $limit;
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching, WordPress.DB.PreparedSQL.NotPrepared -- Dynamic WHERE built strictly from static column clauses and %s/%d placeholders.
		return (array) $wpdb->get_results( $wpdb->prepare( $sql, $args ), ARRAY_A );
	}

	private static function load_row( $shift_id ) {
		global $wpdb;
		$table = Schema::table( 'shifts' );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching -- Loads single shift row by primary key.
		return $wpdb->get_row(
			$wpdb->prepare( 'SELECT * FROM %i WHERE id = %d', $table, (int) $shift_id ),
			ARRAY_A
		);
	}

	private static function format_shift( array $row ) {
		$shift_id    = (int) $row['id'];
		$opened_user = $row['opened_by'] ? get_userdata( (int) $row['opened_by'] ) : false;
		$closed_user = ! empty( $row['closed_by'] ) ? get_userdata( (int) $row['closed_by'] ) : false;
		$moves       = array_values( array_filter( (array) get_option( self::MOVES_PREFIX . $shift_id, array() ), 'is_array' ) );
		$paid_in     = 0.0;
		$paid_out    = 0.0;
		foreach ( $moves as $move ) {
			if ( 'out' === ( $move['type'] ?? '' ) ) {
				$paid_out += (float) ( $move['amount'] ?? 0 );
			} else {
				$paid_in += (float) ( $move['amount'] ?? 0 );
			}
		}
		$decimals = wc_get_price_decimals();
		$denom    = ! empty( $row['denominations_json'] ) ? json_decode( (string) $row['denominations_json'], true ) : null;

		return array(
			'id'             => $shift_id,
			'register_id'    => (string) $row['register_id'],
			'opened_by'      => (int) $row['opened_by'],
			'opened_by_name' => $opened_user ? $opened_user->display_name : '',
			'opened_at'      => (int) $row['opened_at'],
			'opening_float'  => round( (float) $row['opening_float'], $decimals ),
			'status'         => (string) $row['status'],
			'closed_by'      => null === $row['closed_by'] ? null : (int) $row['closed_by'],
			'closed_by_name' => $closed_user ? $closed_user->display_name : null,
			'closed_at'      => null === $row['closed_at'] ? null : (int) $row['closed_at'],
			'expected_cash'  => null === $row['expected_cash'] ? null : round( (float) $row['expected_cash'], $decimals ),
			'counted_cash'   => null === $row['counted_cash'] ? null : round( (float) $row['counted_cash'], $decimals ),
			'variance'       => null === $row['variance'] ? null : round( (float) $row['variance'], $decimals ),
			'variance_note'  => $row['variance_note'],
			'denominations'  => is_array( $denom ) ? $denom : null,
			'paid_in'        => round( $paid_in, $decimals ),
			'paid_out'       => round( $paid_out, $decimals ),
			'cash_moves'     => $moves,
		);
	}

	/**
	 * Computes expected drawer cash across the shift window [opened_at, end_ts], supporting overnight shifts.
	 */
	private static function compute_expected_cash( array $row, $end_ts ) {
		$opened_at   = (int) $row['opened_at'];
		$register_id = (string) $row['register_id'];
		$range       = $opened_at . '...' . (int) $end_ts;
		$cash_sales  = 0.0;

		foreach (
			Reports::each_order(
				array(
					'created_via'  => Plugin::SOURCE,
					'date_created' => $range,
					'status'       => Reports::statuses(),
					'type'         => 'shop_order',
				)
			) as $order
		) {
			if ( ! Reports::on_register( $order, $register_id ) ) {
				continue;
			}
			foreach ( Orders::payments( $order ) as $payment ) {
				if ( 'cash' === ( $payment['method'] ?? '' ) && empty( $payment['paid_at'] ) ) {
					$cash_sales += (float) $payment['amount'];
				}
			}
		}

		// Repayments across every calendar day touched by the shift.
		$day_cursor = date_create_immutable( '@' . $opened_at )->setTimezone( wp_timezone() )->setTime( 0, 0 );
		$end_day    = date_create_immutable( '@' . (int) $end_ts )->setTimezone( wp_timezone() )->setTime( 0, 0 );
		while ( $day_cursor <= $end_day ) {
			foreach (
				Reports::each_order(
					array(
						'type'       => 'shop_order',
						'meta_key'   => Orders::META_PAID_DAY, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
						'meta_value' => $day_cursor->format( 'Y-m-d' ), // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value
					)
				) as $order
			) {
				foreach ( Orders::payments( $order ) as $payment ) {
					$at = isset( $payment['paid_at'] ) ? (int) $payment['paid_at'] : 0;
					if ( 'cash' === ( $payment['method'] ?? '' ) && $at >= $opened_at && $at <= $end_ts && ( $payment['register_id'] ?? '' ) === $register_id ) {
						$cash_sales += (float) $payment['amount'];
					}
				}
			}
			$day_cursor = $day_cursor->modify( '+1 day' );
		}

		$cash_refunds = Reports::cash_refunds_in_range( $range, $register_id );
		$formatted    = self::format_shift( $row );
		$expected     = (float) $row['opening_float'] + $cash_sales - $cash_refunds + $formatted['paid_in'] - $formatted['paid_out'];

		return round( $expected, wc_get_price_decimals() );
	}
}
