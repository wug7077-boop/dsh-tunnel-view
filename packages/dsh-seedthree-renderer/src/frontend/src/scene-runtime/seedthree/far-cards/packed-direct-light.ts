/**
 * 固定三视图×八个滤波采样的方向光代码。常量下标让ANGLE直接读取对应槽位，
 * 避免动态选择NearData结构/法线数组；不减少采样或改变原来的逐项累加顺序。
 * 保留非贡献分支和else：当前ANGLE下逻辑取反会改变NaN行为；逐项isnan又使受光退速。
 */
export function packedDirectLightShader(cullUnusedViews: boolean): string {
  return Array.from({ length: 3 }, (_, view) => {
    const samples = Array.from(
      { length: 8 },
      (_, sample) => /* glsl */ `{
float nearSampleWeight=nearLightWeights[${view}]*nearDataWeight(nearViewData[${view}],${sample});
if(nearSampleWeight<=0.0){}else{
nearViewLight=directLight;
nearViewLight.color=directLight.color*nearSampleWeight;
vec3 nearSampleNormal=nearViewData[${view}].normals[${sample}];
RE_Direct( nearViewLight, geometryPosition, nearSampleNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
float nearCosine=dot(nearSampleNormal,directLight.direction);
float nearConcentration=nearDataConcentration(nearViewData[${view}],${sample});
reflectedLight.directDiffuse+=nearViewLight.color*BRDF_Lambert(material.diffuseContribution)
  *(nearFilteredNdotL(nearCosine,nearConcentration)-max(nearCosine,0.0));
float nearBackSquare=nearFilteredBackSquare(nearCosine,nearConcentration);
reflectedLight.directDiffuse+=nearViewLight.color*BRDF_Lambert(material.diffuseContribution)*uNearTransmissionColor
  * (uNearTransmissionStrength*nearDataTransmission(nearViewData[${view}],${sample}))*nearBackSquare;
}
}`,
    ).join('\n')
    return cullUnusedViews ? `if(nearLightWeights[${view}]<=0.0){}else{\n${samples}\n}` : samples
  }).join('\n')
}
