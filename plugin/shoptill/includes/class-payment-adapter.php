<?php
namespace ShopTill;

use WP_Error;
use WP_REST_Request;

defined( 'ABSPATH' ) || exit;

/**
 * Contract for server-side POS payment terminal / QR / wallet adapters registered via shoptill_payment_adapters.
 */
interface Payment_Adapter {

	/**
	 * Unique adapter slug (e.g. 'stripe_terminal', 'sumup', 'pix').
	 *
	 * @return string
	 */
	public function id();

	/**
	 * Human-readable adapter label.
	 *
	 * @return string
	 */
	public function label();

	/**
	 * Capability flags supported by this adapter (e.g. ['tip' => true, 'surcharge' => false, 'qr' => false]).
	 *
	 * @return array<string, mixed>
	 */
	public function capabilities();

	/**
	 * Creates a payment intent / terminal charge request.
	 *
	 * @param array<string, mixed> $args Request payload.
	 * @return array<string, mixed>|WP_Error
	 */
	public function create_intent( array $args );

	/**
	 * Fetches current state for an existing intent.
	 *
	 * @param string $id Intent identifier.
	 * @return array<string, mixed>|WP_Error
	 */
	public function get_intent( $id );

	/**
	 * Cancels an in-flight intent.
	 *
	 * @param string $id Intent identifier.
	 * @return array<string, mixed>|WP_Error
	 */
	public function cancel_intent( $id );

	/**
	 * Issues an SDK / reader connection token for a register.
	 *
	 * @param array<string, mixed> $args Request payload.
	 * @return array<string, mixed>|WP_Error
	 */
	public function connection_token( array $args );

	/**
	 * Verifies cryptographic signature / authenticity of an incoming webhook request.
	 *
	 * @param WP_REST_Request $request Incoming REST request.
	 * @return bool
	 */
	public function verify_webhook( WP_REST_Request $request );

	/**
	 * Handles a verified webhook event payload.
	 *
	 * @param WP_REST_Request $request Incoming REST request.
	 * @return array<string, mixed>|WP_Error
	 */
	public function handle_webhook( WP_REST_Request $request );
}
