<?php
namespace ShopTill;

defined( 'ABSPATH' ) || exit;

/**
 * Provides WordPress-translated UI strings to the PWA so WordPress language packs translate
 * both backend responses and the browser till from a single shoptill.pot template.
 */
final class I18n {

	/**
	 * Returns key => translated text pairs for the PWA, filterable via shoptill_pwa_messages.
	 *
	 * @return array<string, string>
	 */
	public static function pwa_messages() {
		$messages = array(
			'Sell'                      => __( 'Sell', 'shoptill' ),
			'Orders'                    => __( 'Orders', 'shoptill' ),
			'Reports'                   => __( 'Reports', 'shoptill' ),
			'Settings'                  => __( 'Settings', 'shoptill' ),
			'Search'                    => __( 'Search', 'shoptill' ),
			'Search products'           => __( 'Search products', 'shoptill' ),
			'All'                       => __( 'All', 'shoptill' ),
			'Pinned'                    => __( 'Pinned', 'shoptill' ),
			'Recent'                    => __( 'Recent', 'shoptill' ),
			'Cart'                      => __( 'Cart', 'shoptill' ),
			'Charge'                    => __( 'Charge', 'shoptill' ),
			'Clear'                     => __( 'Clear', 'shoptill' ),
			'Park'                      => __( 'Park', 'shoptill' ),
			'Parked'                    => __( 'Parked', 'shoptill' ),
			'Custom item'               => __( 'Custom item', 'shoptill' ),
			'Discount'                  => __( 'Discount', 'shoptill' ),
			'Customer'                  => __( 'Customer', 'shoptill' ),
			'Tax exempt'                => __( 'Tax exempt', 'shoptill' ),
			'Subtotal'                  => __( 'Subtotal', 'shoptill' ),
			'Tax'                       => __( 'Tax', 'shoptill' ),
			'Total'                     => __( 'Total', 'shoptill' ),
			'TOTAL'                     => __( 'TOTAL', 'shoptill' ),
			'Delivery'                  => __( 'Delivery', 'shoptill' ),
			'Collect'                   => __( 'Collect', 'shoptill' ),
			'Deliver'                   => __( 'Deliver', 'shoptill' ),
			'Tip'                       => __( 'Tip', 'shoptill' ),
			'Cash'                      => __( 'Cash', 'shoptill' ),
			'Card'                      => __( 'Card', 'shoptill' ),
			'Bank transfer'             => __( 'Bank transfer', 'shoptill' ),
			'Cheque'                    => __( 'Cheque', 'shoptill' ),
			'Other'                     => __( 'Other', 'shoptill' ),
			'Tendered'                  => __( 'Tendered', 'shoptill' ),
			'Change'                    => __( 'Change', 'shoptill' ),
			'Still owed'                => __( 'Still owed', 'shoptill' ),
			'Refund'                    => __( 'Refund', 'shoptill' ),
			'Refunded'                  => __( 'Refunded', 'shoptill' ),
			'Exchange'                  => __( 'Exchange', 'shoptill' ),
			'Credit Note'               => __( 'Credit Note', 'shoptill' ),
			'Receipt'                   => __( 'Receipt', 'shoptill' ),
			'Print'                     => __( 'Print', 'shoptill' ),
			'Email'                     => __( 'Email', 'shoptill' ),
			'Sign in'                   => __( 'Sign in', 'shoptill' ),
			'Sign out'                  => __( 'Sign out', 'shoptill' ),
			'Lock till'                 => __( 'Lock till', 'shoptill' ),
			'Switch cashier'            => __( 'Switch cashier', 'shoptill' ),
			'Enter PIN'                 => __( 'Enter PIN', 'shoptill' ),
			'Open shift'                => __( 'Open shift', 'shoptill' ),
			'Close shift'               => __( 'Close shift', 'shoptill' ),
			'Opening float'             => __( 'Opening float', 'shoptill' ),
			'Cash in'                   => __( 'Cash in', 'shoptill' ),
			'Cash out'                  => __( 'Cash out', 'shoptill' ),
			'Expected cash'             => __( 'Expected cash', 'shoptill' ),
			'Counted cash'              => __( 'Counted cash', 'shoptill' ),
			'Variance'                  => __( 'Variance', 'shoptill' ),
			'Cash rounding'             => __( 'Cash rounding', 'shoptill' ),
			'Out of stock'              => __( 'Out of stock', 'shoptill' ),
			'Low stock'                 => __( 'Low stock', 'shoptill' ),
			'Backorder'                 => __( 'Backorder', 'shoptill' ),
			'New product'               => __( 'New product', 'shoptill' ),
			'Save'                      => __( 'Save', 'shoptill' ),
			'Cancel'                    => __( 'Cancel', 'shoptill' ),
			'Done'                      => __( 'Done', 'shoptill' ),
			'Remove'                    => __( 'Remove', 'shoptill' ),
			'Note'                      => __( 'Note', 'shoptill' ),
			'Offline'                   => __( 'Offline', 'shoptill' ),
			'Online'                    => __( 'Online', 'shoptill' ),
			'Syncing'                   => __( 'Syncing', 'shoptill' ),
			'Customer display'          => __( 'Customer display', 'shoptill' ),
			'Thank you'                 => __( 'Thank you', 'shoptill' ),
			'{count} item'              => __( '{count} item', 'shoptill' ),
			'{count} items'             => __( '{count} items', 'shoptill' ),
			'{count} order to pack'     => __( '{count} order to pack', 'shoptill' ),
			'{count} orders to pack'    => __( '{count} orders to pack', 'shoptill' ),
			'{count} left'              => __( '{count} left', 'shoptill' ),
			'Needs manager review'      => __( 'Needs manager review', 'shoptill' ),
			'Verify customer age ({age}+)' => __( 'Verify customer age ({age}+)', 'shoptill' ),
		);

		return (array) apply_filters( 'shoptill_pwa_messages', $messages );
	}
}
