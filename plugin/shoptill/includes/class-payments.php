<?php
namespace ShopTill;

use WP_Error;
use WP_REST_Request;
use WP_REST_Response;

defined( 'ABSPATH' ) || exit;

/**
 * Payment adapter registry and fail-closed REST endpoints for terminals, QR wallets and webhooks.
 */
final class Payments {

	public static function init() {
		// Ensures Payment_Adapter autoloads when Plugin initializes so external integrations can implement it.
		interface_exists( Payment_Adapter::class );
	}

	/**
	 * Returns registered Payment_Adapter instances keyed by adapter ID.
	 *
	 * @return array<string, Payment_Adapter>
	 */
	public static function adapters() {
		$raw      = apply_filters( 'shoptill_payment_adapters', array() );
		$adapters = array();
		if ( is_array( $raw ) ) {
			foreach ( $raw as $adapter ) {
				if ( $adapter instanceof Payment_Adapter ) {
					$id = sanitize_key( (string) $adapter->id() );
					if ( '' !== $id ) {
						$adapters[ $id ] = $adapter;
					}
				}
			}
		}
		return $adapters;
	}

	/**
	 * Looks up a single adapter by ID.
	 *
	 * @param string $adapter_id Adapter identifier.
	 * @return Payment_Adapter|WP_Error
	 */
	public static function adapter( $adapter_id ) {
		$id       = sanitize_key( (string) $adapter_id );
		$adapters = self::adapters();
		if ( '' === $id && 1 === count( $adapters ) ) {
			return reset( $adapters );
		}
		if ( '' === $id || ! isset( $adapters[ $id ] ) ) {
			return new WP_Error( 'shoptill_payment_adapter_not_found', __( 'Unknown payment adapter.', 'shoptill' ), array( 'status' => 404 ) );
		}
		return $adapters[ $id ];
	}

	public static function list_adapters() {
		$out = array();
		foreach ( self::adapters() as $id => $adapter ) {
			$caps  = $adapter->capabilities();
			$out[] = array(
				'id'           => $id,
				'label'        => (string) $adapter->label(),
				'capabilities' => is_array( $caps ) ? $caps : array(),
			);
		}
		return array( 'adapters' => $out );
	}

	public static function create_intent( WP_REST_Request $request ) {
		return self::dispatch( $request, 'create_intent', false, 201 );
	}

	public static function get_intent( WP_REST_Request $request ) {
		return self::dispatch( $request, 'get_intent', true );
	}

	public static function cancel_intent( WP_REST_Request $request ) {
		return self::dispatch( $request, 'cancel_intent', true );
	}

	public static function connection_token( WP_REST_Request $request ) {
		return self::dispatch( $request, 'connection_token', false );
	}

	private static function dispatch( WP_REST_Request $request, $method, $pass_id = false, $status = 200 ) {
		$body    = (array) $request->get_json_params();
		$adapter = self::adapter( Plugin::text( $body['adapter_id'] ?? $request['adapter_id'] ?? '' ) );
		if ( is_wp_error( $adapter ) ) {
			return $adapter;
		}
		$arg = $pass_id ? sanitize_text_field( Plugin::text( $request['id'] ) ) : $body;
		$res = $adapter->{$method}( $arg );
		if ( is_wp_error( $res ) || 200 === (int) $status ) {
			return $res;
		}
		return new WP_REST_Response( $res, (int) $status );
	}

	/**
	 * Fail-closed webhook handler requiring both an existing adapter and verified signature.
	 */
	public static function webhook( WP_REST_Request $request ) {
		$adapter = self::adapter( Plugin::text( $request['adapter_id'] ?? '' ) );
		if ( is_wp_error( $adapter ) ) {
			return $adapter;
		}
		$verified = $adapter->verify_webhook( $request )
			&& (bool) apply_filters( 'shoptill_verify_payment_webhook', true, $adapter, $request );
		if ( ! $verified ) {
			return new WP_Error( 'shoptill_webhook_unauthorized', __( 'Invalid payment webhook signature.', 'shoptill' ), array( 'status' => 401 ) );
		}
		return $adapter->handle_webhook( $request );
	}
}
