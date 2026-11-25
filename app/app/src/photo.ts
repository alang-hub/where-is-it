import * as ImageManipulator from 'expo-image-manipulator';

export interface LocalPhoto {
  uri: string;
  name: string;
  type: string;
}

/**
 * 拍照/选图后统一压到 1600px WebP。
 *
 * 上传前压一次，NAS 上少存几 MB；AI 识别接口也只收到这个尺寸。
 * 失败时把原图抛回去，不能因为压缩失败就让用户重拍。
 */
export async function preparePhoto(uri: string, prefix = 'photo'): Promise<LocalPhoto> {
  try {
    const manipulated = await ImageManipulator.manipulateAsync(
      uri,
      [{ resize: { width: 1600 } }],
      { compress: 0.8, format: ImageManipulator.SaveFormat.WEBP },
    );
    return {
      uri: manipulated.uri,
      name: `${prefix}-${Date.now()}.webp`,
      type: 'image/webp',
    };
  } catch {
    return {
      uri,
      name: `${prefix}-${Date.now()}.jpg`,
      type: 'image/jpeg',
    };
  }
}
