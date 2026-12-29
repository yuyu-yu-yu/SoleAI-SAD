import 'package:flutter/material.dart';

import '../services/product_app_jump_service.dart';

class ProductAppJumpButton extends StatefulWidget {
  const ProductAppJumpButton({
    required this.platform,
    required this.productId,
    this.productUrl,
    this.brandId,
    this.compact = false,
    this.client,
    this.candidateItemId,
    this.checkHandoff,
    super.key,
  });

  final String? candidateItemId;
  final Future<Map<String, dynamic>> Function(String id)? checkHandoff;
  final String platform;
  final String? productId;
  final String? productUrl;
  final String? brandId;
  final bool compact;
  final ProductAppJumpClient? client;

  @override
  State<ProductAppJumpButton> createState() => _ProductAppJumpButtonState();
}

class _ProductAppJumpButtonState extends State<ProductAppJumpButton> {
  bool _launching = false;

  void _notice(String message) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  Future<bool> _confirm(ProductAppJumpButton original) async {
    final check = original.checkHandoff;
    if (check == null) return true;
    final id = original.candidateItemId;
    if (id == null || id.isEmpty) {
      _notice('缺少商品信息，请刷新列表后再试。');
      return false;
    }
    bool current() =>
        mounted &&
        widget.candidateItemId == id &&
        widget.platform == original.platform &&
        widget.productId == original.productId &&
        widget.productUrl == original.productUrl &&
        widget.brandId == original.brandId;
    final Map<String, dynamic> data;
    try {
      data = await check(id);
    } catch (_) {
      if (current()) _notice('暂时无法核对价格，请稍后重试。');
      return false;
    }
    if (!mounted || !current()) return false;
    final action = data['action'];
    if (data['candidateItemId'] != id ||
        data['platform'] != original.platform ||
        data['productUrl'] != original.productUrl ||
        (action != 'review' && action != 'confirm')) {
      _notice(data['reason'] == 'OUT_OF_STOCK' ? '该商品已缺货。' : '商品信息已变化，请刷新列表。');
      return false;
    }
    final confirmed = action == 'confirm';
    final amount = data['deliveredTotalFen'];
    final expiry = DateTime.tryParse(data['expiresAt']?.toString() ?? '');
    bool fresh() => expiry != null && DateTime.now().isBefore(expiry);
    if (confirmed &&
        (data['currency'] != 'CNY' ||
            amount is! int ||
            amount < 0 ||
            !fresh())) {
      _notice('报价已失效，请重新核对。');
      return false;
    }
    final approved = await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text(confirmed ? '跳转前确认' : '当前到手价未确认'),
        content: Text(confirmed
            ? '含运费到手价 ¥${(amount / 100).toStringAsFixed(2)}\n规格 ${data['skuId']} · ${data['deliveryContext']}\n最终以平台结算页为准。'
            : '列表价格仅供参考，请在平台核对规格、库存和运费。'),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(dialog, false),
              child: const Text('取消')),
          FilledButton(
              onPressed: () => Navigator.pop(dialog, true),
              child: Text(confirmed ? '确认前往' : '仅去平台查价')),
        ],
      ),
    );
    if (!current() || approved != true) return false;
    if (confirmed && !fresh()) {
      _notice('报价已过期，请再次核对。');
      return false;
    }
    return true;
  }

  Future<void> _launch() async {
    if (_launching) return;
    setState(() => _launching = true);
    final client = widget.client ?? ProductAppJumpService.instance;
    final support = client.supportFor(widget.platform);
    ProductAppJumpResult result;
    try {
      final original = widget;
      if (!await _confirm(original) ||
          !mounted ||
          original.candidateItemId != widget.candidateItemId ||
          original.productUrl != widget.productUrl ||
          original.productId != widget.productId ||
          original.platform != widget.platform ||
          original.brandId != widget.brandId) {
        if (mounted) setState(() => _launching = false);
        return;
      }
      result = await client.launchProduct(
        ProductAppJumpRequest(
          platform: widget.platform,
          productId: widget.productId,
          productUrl: widget.productUrl,
          brandId: widget.brandId,
        ),
      );
    } catch (_) {
      result = const ProductAppJumpResult(
        ProductAppJumpStatus.launchFailed,
      );
    }
    if (!mounted) return;
    setState(() => _launching = false);
    if (result.launched) return;

    final message = switch (result.status) {
      ProductAppJumpStatus.productIdMissing =>
        '缺少平台商品 ID，无法打开${support.appLabel} App。',
      ProductAppJumpStatus.platformUnsupported =>
        '暂不支持跳转到${support.appLabel} App。',
      ProductAppJumpStatus.appUnavailable =>
        '未检测到${support.appLabel} App，或该 App 不支持此商品链接。',
      ProductAppJumpStatus.launchFailed =>
        '打开${support.appLabel} App 失败，请稍后重试。',
      ProductAppJumpStatus.launched => '',
    };
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  @override
  Widget build(BuildContext context) {
    final client = widget.client ?? ProductAppJumpService.instance;
    final support = client.supportFor(widget.platform);
    if (!support.supported) return const SizedBox.shrink();

    final label = '去${support.appLabel} App 查看';
    if (widget.compact) {
      return SizedBox(
        width: double.infinity,
        height: 30,
        child: FilledButton(
          key: const ValueKey('product-app-jump-button'),
          onPressed: _launching ? null : _launch,
          style: FilledButton.styleFrom(
            minimumSize: Size.zero,
            padding: const EdgeInsets.symmetric(horizontal: 8),
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            visualDensity: VisualDensity.compact,
            textStyle: const TextStyle(
              fontSize: 10,
              fontWeight: FontWeight.w700,
            ),
          ),
          child: Text(
            _launching
                ? (widget.checkHandoff == null ? '正在打开...' : '核对中…')
                : label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      );
    }

    return FilledButton.icon(
      key: const ValueKey('product-app-jump-button'),
      onPressed: _launching ? null : _launch,
      icon: _launching
          ? const SizedBox(
              width: 16,
              height: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : const Icon(Icons.open_in_new_rounded, size: 16),
      label: Text(_launching
          ? (widget.checkHandoff == null ? '正在打开...' : '核对中…')
          : label),
    );
  }
}
