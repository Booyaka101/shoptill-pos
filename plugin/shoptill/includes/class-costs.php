<?php
namespace ShopTill;

use Automattic\WooCommerce\Internal\CostOfGoodsSold\CostOfGoodsSoldController;
use WC_Order;
use WC_Order_Item_Product;
use WC_Product;

defined( 'ABSPATH' ) || exit;

/**
 * Product costs from WooCommerce native Cost of Goods Sold or a third-party cost plugin
 * (WPFactory "Cost of Goods for WooCommerce" or SkyVerge "WooCommerce Cost of Goods").
 *
 * A product with no cost is missing information, not free to sell: costs come back null rather
 * than zero, and the report keeps what was sold without one apart.
 */
final class Costs {

	const ALG_COST  = '_alg_wc_cog_cost';
	const ALG_ITEM  = '_alg_wc_cog_item_cost';
	const COG_COST  = '_wc_cog_cost';
	const COG_ITEM  = '_wc_cog_item_cost';
	const UNIT_COST = '_shoptill_cogs_unit_cost';

	/**
	 * Registers hooks that keep frozen till unit costs intact during WooCommerce COGS calculations.
	 */
	public static function init() {
		add_filter( 'woocommerce_calculated_order_item_cogs_value', array( __CLASS__, 'filter_calculated_item_cogs' ), 10, 2 );
	}

	/**
	 * Preserves ShopTill's frozen per-unit cost when WooCommerce recalculates line or refund COGS.
	 *
	 * @param float|null    $value Calculated COGS value from WooCommerce core.
	 * @param \WC_Order_Item $item Order or refund line item.
	 * @return float|null
	 */
	public static function filter_calculated_item_cogs( $value, $item ) {
		if ( ! $item instanceof WC_Order_Item_Product ) {
			return $value;
		}
		$unit = self::stored_unit_cost( $item );
		if ( null !== $unit ) {
			return $unit * (float) $item->get_quantity();
		}
		$refunded_item_id = (int) $item->get_meta( '_refunded_item_id' );
		if ( $refunded_item_id > 0 && class_exists( 'WC_Order_Factory' ) ) {
			$orig = \WC_Order_Factory::get_order_item( $refunded_item_id );
			if ( $orig instanceof WC_Order_Item_Product ) {
				$orig_unit = self::stored_unit_cost( $orig );
				if ( null !== $orig_unit ) {
					return $orig_unit * (float) $item->get_quantity();
				}
			}
		}
		return $value;
	}

	/**
	 * Whether WooCommerce's built-in Cost of Goods Sold feature is enabled.
	 */
	public static function native_active() {
		if ( function_exists( 'wc_get_container' ) && class_exists( CostOfGoodsSoldController::class ) ) {
			try {
				$controller = wc_get_container()->get( CostOfGoodsSoldController::class );
				if ( is_object( $controller ) && method_exists( $controller, 'feature_is_enabled' ) ) {
					return (bool) $controller->feature_is_enabled();
				}
			} catch ( \Throwable $e ) {
				// Fall back to the WooCommerce feature option below.
			}
		}
		return 'yes' === get_option( 'woocommerce_feature_cost_of_goods_sold_enabled' );
	}

	/**
	 * Whether WPFactory's Cost of Goods plugin (either generation) is active.
	 */
	private static function wpfactory_active() {
		return function_exists( 'wpfcogs' ) || function_exists( 'alg_wc_cog' );
	}

	/**
	 * Whether a supported third-party cost plugin (WPFactory or SkyVerge) is active.
	 */
	private static function plugin_active() {
		return self::wpfactory_active() || class_exists( 'WC_COG' );
	}

	/**
	 * Whether native WooCommerce COGS or a supported cost plugin is active.
	 */
	public static function active() {
		return self::plugin_active() || self::native_active();
	}

	/**
	 * Staff who may see costs and profit: anyone WooCommerce trusts to edit products, plus
	 * WPFactory's own user allow-list when WPFactory is active.
	 *
	 * @param int|null $user_id Originating user ID; defaults to the current user.
	 * @return bool
	 */
	public static function may_see( $user_id = null ) {
		$user_id = null === $user_id ? get_current_user_id() : (int) $user_id;
		if ( ! self::active() || ! $user_id || ! user_can( $user_id, 'edit_products' ) ) {
			return false;
		}
		if ( ! self::wpfactory_active() || ! function_exists( 'wpfcogs_is_user_allowed' ) ) {
			return true;
		}
		$current = get_current_user_id();
		if ( $user_id === $current ) {
			return (bool) wpfcogs_is_user_allowed();
		}
		wp_set_current_user( $user_id );
		try {
			return (bool) wpfcogs_is_user_allowed();
		} finally {
			wp_set_current_user( $current );
		}
	}

	/**
	 * SkyVerge's plugin, and only it, on the shop. Its meta keys are then the ones costs belong in.
	 */
	private static function skyverge_only() {
		return class_exists( 'WC_COG' ) && ! self::wpfactory_active();
	}

	/**
	 * The product meta key the shop's third-party cost plugin reads.
	 */
	private static function product_key() {
		return self::skyverge_only() ? self::COG_COST : self::ALG_COST;
	}

	/**
	 * The order item meta key that goes with product_key().
	 */
	private static function item_key() {
		return self::skyverge_only() ? self::COG_ITEM : self::ALG_ITEM;
	}

	/**
	 * Reads a product's own native COGS value, preserving an explicit 0.0 that WC_Product collapses
	 * to null on non-variations when load_cogs_data() calls set_props().
	 */
	private static function native_own_cogs_value( WC_Product $product ) {
		if ( ! method_exists( $product, 'get_cogs_value' ) ) {
			return null;
		}
		$own = $product->get_cogs_value();
		if ( null !== $own ) {
			return (float) $own;
		}
		$raw = get_post_meta( $product->get_id(), '_cogs_total_value', true );
		if ( '' !== $raw && is_numeric( $raw ) ) {
			return (float) $raw;
		}
		return null;
	}

	/**
	 * Reads a product's nullable unit cost from WooCommerce native COGS, handling variation
	 * inheritance and additive mode without collapsing unset costs to 0.0.
	 */
	private static function native_product_cost( WC_Product $product ) {
		$own = self::native_own_cogs_value( $product );
		if ( $product->is_type( 'variation' ) && $product->get_parent_id() ) {
			$additive = method_exists( $product, 'get_cogs_value_is_additive' ) && $product->get_cogs_value_is_additive();
			if ( ! $additive && null !== $own ) {
				return $own;
			}
			$parent     = wc_get_product( $product->get_parent_id() );
			$parent_val = $parent instanceof WC_Product ? self::native_own_cogs_value( $parent ) : null;
			if ( $additive ) {
				if ( null === $own && null === $parent_val ) {
					return null;
				}
				return ( null === $parent_val ? 0.0 : $parent_val ) + ( null === $own ? 0.0 : $own );
			}
			return $parent_val;
		}
		return $own;
	}

	/**
	 * Saves a product's native COGS value on a fresh instance so prior atomic stock edits are kept.
	 */
	private static function save_native_product_cost( WC_Product $product, $cost ) {
		$id    = $product->get_id();
		$fresh = $id > 0 ? wc_get_product( $id ) : $product;
		if ( ! $fresh instanceof WC_Product || ! method_exists( $fresh, 'set_cogs_value' ) ) {
			return;
		}
		$value = '' === $cost ? null : (float) $cost;
		$fresh->set_cogs_value( $value );
		// WC_Product::adjust_cogs_value_before_set() collapses 0.0 to null on non-variations, which
		// would turn an explicit zero cost into an uncosted product.
		$keep_zero = null !== $value && 0.0 === $value
			? static function ( $saved, $target ) use ( $id ) {
				return ( $target instanceof WC_Product && $target->get_id() === $id ) ? 0.0 : $saved;
			}
			: null;
		if ( $keep_zero ) {
			add_filter( 'woocommerce_save_product_cogs_value', $keep_zero, 10, 2 );
		}
		try {
			$fresh->save();
		} finally {
			if ( $keep_zero ) {
				remove_filter( 'woocommerce_save_product_cogs_value', $keep_zero, 10 );
			}
		}
	}

	/**
	 * Reads the first numeric meta value across $keys on an order item, or null.
	 *
	 * @param object   $item Order item.
	 * @param string[] $keys Meta keys in precedence order.
	 * @return float|null
	 */
	private static function item_meta_cost( $item, array $keys ) {
		foreach ( $keys as $key ) {
			$cost = $item->get_meta( $key );
			if ( '' !== $cost && null !== $cost && is_numeric( $cost ) ) {
				return (float) $cost;
			}
		}
		return null;
	}

	private static function plugin_item_cost( $item ) {
		return self::item_meta_cost( $item, array( self::ALG_ITEM, self::COG_ITEM ) );
	}

	private static function stored_unit_cost( $item ) {
		return self::item_meta_cost( $item, array( self::UNIT_COST ) );
	}

	/**
	 * Derives a per-unit cost from WooCommerce's line-total _cogs_value when no unit meta exists.
	 */
	private static function native_item_cost( $item ) {
		if ( ! self::native_active() || ! method_exists( $item, 'has_cogs' ) || ! $item->has_cogs() || ! method_exists( $item, 'get_cogs_value' ) ) {
			return null;
		}
		$line_cost = (float) $item->get_cogs_value();
		if ( $line_cost <= 0.0 ) {
			return null;
		}
		$qty = abs( (float) $item->get_quantity() );
		return $line_cost / ( $qty > 0.0 ? $qty : 1.0 );
	}

	/**
	 * Stores the frozen unit cost and the WooCommerce native line-total COGS value on an item.
	 */
	private static function write_native_item_cost( WC_Order_Item_Product $item, $unit_cost ) {
		$unit = (float) $unit_cost;
		$item->update_meta_data( self::UNIT_COST, wc_format_decimal( $unit ) );
		if ( method_exists( $item, 'set_cogs_value' ) ) {
			$item->set_cogs_value( $unit * (float) $item->get_quantity() );
		}
	}

	/**
	 * A product's unit cost, or null when none is set. Third-party plugins take precedence when
	 * active; otherwise WooCommerce native COGS is read with variation inheritance and additive mode.
	 */
	public static function product_cost( $product ) {
		if ( ! $product ) {
			return null;
		}
		if ( self::plugin_active() ) {
			$ids = array( $product->get_id() );
			if ( $product->get_parent_id() ) {
				$ids[] = $product->get_parent_id();
			}
			foreach ( $ids as $id ) {
				foreach ( array( self::product_key(), self::COG_COST ) as $key ) {
					$cost = get_post_meta( $id, $key, true );
					if ( '' !== $cost && is_numeric( $cost ) ) {
						return (float) $cost;
					}
				}
			}
		}
		if ( self::native_active() && $product instanceof WC_Product ) {
			return self::native_product_cost( $product );
		}
		return null;
	}

	/**
	 * Saves a product's unit cost to every active backend. An empty string clears it.
	 */
	public static function set_product_cost( WC_Product $product, $cost ) {
		if ( self::plugin_active() ) {
			$id = $product->get_id();
			if ( '' === $cost ) {
				delete_post_meta( $id, self::product_key() );
			} else {
				update_post_meta( $id, self::product_key(), wc_format_decimal( (float) $cost ) );
			}
		}
		if ( self::native_active() ) {
			self::save_native_product_cost( $product, $cost );
		}
	}

	/**
	 * The unit cost frozen onto an order item when it was sold, or null.
	 */
	public static function item_cost( $item ) {
		$plugin_cost = self::plugin_item_cost( $item );
		if ( null !== $plugin_cost ) {
			return $plugin_cost;
		}
		$unit = self::stored_unit_cost( $item );
		if ( null !== $unit ) {
			return $unit;
		}
		return self::native_item_cost( $item );
	}

	/**
	 * Freezes a cost the till itself had when the sale was made, for a sale that syncs after the
	 * product's cost has moved: it is costed as the stock it actually sold.
	 */
	public static function freeze( WC_Order_Item_Product $item, $cost ) {
		if ( self::plugin_active() ) {
			$item->update_meta_data( self::item_key(), (float) $cost );
		}
		if ( self::native_active() ) {
			self::write_native_item_cost( $item, $cost );
		}
	}

	/**
	 * Stamps each of the order's items with the cost as it stands when not already frozen,
	 * and recalculates the order's native COGS total when WooCommerce COGS is active.
	 */
	public static function stamp_items( WC_Order $order ) {
		if ( ! self::active() ) {
			return false;
		}
		$plugin_on = self::plugin_active();
		$native_on = self::native_active();
		$stamped   = false;
		$run       = static function () use ( $order, $plugin_on, $native_on, &$stamped ) {
			foreach ( $order->get_items() as $item ) {
				if ( ! $item instanceof WC_Order_Item_Product ) {
					continue;
				}
				$existing_plugin = $plugin_on ? self::plugin_item_cost( $item ) : null;
				$existing_unit   = $native_on ? self::stored_unit_cost( $item ) : null;
				$need_plugin     = $plugin_on && null === $existing_plugin;
				$need_native     = $native_on && null === $existing_unit;
				if ( ! $need_plugin && ! $need_native ) {
					continue;
				}
				$cost = null !== $existing_plugin ? $existing_plugin : $existing_unit;
				if ( null === $cost ) {
					$product = $item->get_product();
					if ( $product ) {
						$cost = self::product_cost( $product );
						if ( null !== $cost && $plugin_on ) {
							// The filter WPFactory's own stamping applies, so shops that adjust costs there are followed.
							$cost = apply_filters( 'wpfcogs_order_item_cost', $cost, $product->get_id(), $item->get_id(), $item ); // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedHooknameFound -- Integrates with WPFactory Cost of Goods filter.
						}
					}
				}
				if ( null === $cost ) {
					$cost = self::native_item_cost( $item );
				}
				if ( null === $cost ) {
					continue;
				}
				if ( $need_plugin ) {
					$item->update_meta_data( self::item_key(), (float) $cost );
				}
				if ( $need_native ) {
					self::write_native_item_cost( $item, $cost );
				}
				$item->save();
				$stamped = true;
			}
			if ( $native_on && method_exists( $order, 'has_cogs' ) && $order->has_cogs() && method_exists( $order, 'calculate_cogs_total_value' ) ) {
				$before = method_exists( $order, 'get_cogs_total_value' ) ? (float) $order->get_cogs_total_value() : null;
				$after  = (float) $order->calculate_cogs_total_value();
				if ( $stamped || null === $before || abs( $after - $before ) > 0.00001 ) {
					$order->save();
				}
			}
		};

		if ( $order->get_id() > 0 ) {
			Fiscal::run_internal_save( $order->get_id(), $run );
		} else {
			$run();
		}
		return $stamped;
	}
}
