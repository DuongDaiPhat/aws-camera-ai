# Ảnh phục vụ E2E người thứ 2

Các ảnh màu 80×60 trong thư mục này được tạo bằng chương trình, không chứa ảnh người thật. Sáu bản PNG có tên khác nhau phục vụ kiểm tra thứ tự file và chỉ số chọn khuôn mặt. `broken.png` cố ý chứa dữ liệu không giải mã được.

Các ca mocked kiểm tra upload, preview, multipart field `images`, tên/MIME/thứ tự file và lựa chọn khuôn mặt theo response giả lập. Request interception của Chromium có thể không cung cấp bytes của file trong multipart, nên recorder không dùng số bytes lấy từ route để chứng minh ảnh đã đến backend.

Ca live lấy ảnh khuôn mặt thật được phép sử dụng qua `E2E_KNOWN_FACE_IMAGE_PATH` ngoài Git, cùng dịch vụ xử lý ảnh thật. Ảnh màu ở đây không phải bằng chứng nghiệm thu AI.
