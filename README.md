# Đường Về

Trình nghe nhạc cá nhân, không quảng cáo, chạy trên GitHub Pages. Trên iPhone, nhạc vẫn phát khi khoá màn hình hoặc chuyển sang app khác. Màn hình khoá có ảnh bìa, nút phát/tạm dừng, bài trước và bài sau.

## Bật GitHub Pages

1. Vào repo → **Settings** → **Pages**.
2. Mục *Source* chọn **Deploy from a branch**, chọn nhánh `main`, thư mục `/ (root)`, rồi bấm **Save**.
3. Khoảng 1 phút sau, trang có ở địa chỉ `https://alfredphan.github.io/website-listen-music/`.

## Thêm nhạc

**Cách 1: upload lên GitHub (nghe được trên mọi máy)**

- Vào thư mục `music` trong repo → **Add file** → **Upload files**, rồi kéo file mp3 hoặc m4a vào.
- Tên bài, ca sĩ và ảnh bìa được đọc từ thông tin trong file. Nếu file không có thông tin, đặt tên theo dạng `Ca sĩ - Tên bài.mp3`. Bài không có ảnh bìa sẽ được vẽ một bìa riêng.
- Upload qua web: tối đa 25 MB mỗi file. Không dùng Git LFS, vì GitHub Pages không phát được file LFS.
- Trên điện thoại: nút **•••** → **Làm mới danh sách** để thấy bài mới.

**Cách 2: thêm từ iPhone (chỉ lưu trên máy đó)**

- Nút **•••** → **Thêm nhạc từ máy** → chọn file trong app Tệp.

## Nghe offline cho đỡ tốn 4G

- Bấm **•••** cạnh một bài → **Tải về để nghe khi mất mạng**.
- Nút **•••** trên cùng → **Tải tất cả để nghe khi mất mạng**.
- Tab **Đã tải về máy** chỉ hiện các bài đã có trên máy. Khi mất mạng, trang chỉ phát các bài này.

## Thao tác nhanh

- **Lên đường**: phát cả danh sách từ đầu. Nút bên cạnh: phát ngẫu nhiên.
- Trong màn hình đang phát: vuốt ảnh bìa sang trái/phải để chuyển bài, vuốt xuống để đóng, chạm vào vạch đường để tua.
- **Tiếp theo**: xem hàng chờ. **••• → Phát tiếp theo** ở một bài để chèn nó lên đầu hàng chờ.

## Cài lên màn hình chính iPhone

Mở trang bằng **Safari** → nút **Chia sẻ** → **Thêm vào MH chính**. Sau đó mở bằng icon như một app bình thường. Khi có bản mới, app tự cập nhật ở lần mở kế tiếp.

> Lưu ý: iOS có thể xoá dữ liệu của web nếu lâu không mở (khoảng vài tuần). Nhạc upload lên GitHub thì không mất, tải lại là được.

## Mẹo khi đi xe

- Nghe qua tai nghe Bluetooth: bấm nút trên tai nghe để phát, dừng hoặc chuyển bài.
- Nút lặp mặc định là **Lặp cả list**, nên nhạc phát liên tục.

Phông chữ Be Vietnam Pro và Big Shoulders Display dùng giấy phép SIL Open Font License.
