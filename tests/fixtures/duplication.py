def calculate_order_total(items, tax_rate):
    subtotal = 0.0
    for item in items:
        price = item["price"] * item["quantity"]
        if item.get("discount"):
            price = price * (1 - item["discount"])
        subtotal += price
    tax = subtotal * tax_rate
    shipping = 5.99 if subtotal < 50 else 0.0
    grand = subtotal + tax + shipping
    return round(grand, 2)


def calculate_cart_total(products, vat_rate):
    subtotal = 0.0
    for product in products:
        price = product["price"] * product["quantity"]
        if product.get("discount"):
            price = price * (1 - product["discount"])
        subtotal += price
    tax = subtotal * vat_rate
    shipping = 5.99 if subtotal < 50 else 0.0
    grand = subtotal + tax + shipping
    return round(grand, 2)


def something_entirely_different(x):
    return x * 2 + 1
