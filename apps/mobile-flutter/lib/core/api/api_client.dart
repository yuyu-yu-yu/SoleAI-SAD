class ApiClient {
  ApiClient({required this.baseUrl});

  final String baseUrl;

  Uri endpoint(String path) {
    final normalizedPath = path.startsWith('/') ? path : '/$path';
    return Uri.parse('$baseUrl$normalizedPath');
  }
}
